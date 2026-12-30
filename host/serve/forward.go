// What a copy of the server that doesn't lead does with a request
// (EXTENSIONS.md, "Backups"), but for pages (reads.go): it has the one that leads answer it,
// over the copies' own connections (copynet.go). While none leads, it waits a
// little. A request that may have been taken is never sent twice: its
// client is told UNAVAILABLE (or 503), and decides.
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/backoff"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/peer"
	"google.golang.org/grpc/status"
)

const (
	// notTaken marks an answer (a gRPC trailer, a header) that says that the
	// copy asked doesn't lead, and did nothing
	notTaken = "raisin-not-taken"
	// taken marks a stream (a gRPC header) whose request was taken
	taken = "raisin-taken"
	// holding is how long a request waits for a copy that leads
	holding = 2 * time.Second
	// onTheWay is how long the answer of one that leads no more may take
	onTheWay = 250 * time.Millisecond
)

// route returns here = true once this copy takes requests, or else what
// came of having the one that leads answer it (send, which says whether it
// may have been taken). inner: another copy sent it, and is told if this one
// doesn't lead.
func (c *copies) route(ctx context.Context, inner bool, send func(ctx context.Context, to string) (taken bool, err error)) (here bool, err error) {
	limit := time.Now().Add(holding)
	for {
		if c.takes() {
			return true, nil
		}
		if inner {
			return false, errNotLeading
		}
		if to, gone := c.leader(); to != "" && to != c.name {
			sending, cancel := context.WithCancelCause(ctx)
			go func() {
				select {
				case <-gone:
					// it leads no more, and may never answer; but one that
					// handed over has answers on the way
					select {
					case <-time.After(onTheWay):
						cancel(errNotLeading)
					case <-sending.Done():
					}
				case <-sending.Done():
				}
			}()
			sent, err := send(sending, to)
			if err != nil && context.Cause(sending) == errNotLeading {
				err = errNotLeading
			}
			cancel(nil)
			if sent {
				return false, err
			}
		}
		if time.Now().After(limit) {
			return false, errNotLeading
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// ---- gRPC

// fromCopy says whether a request came from another copy of the server.
func fromCopy(ctx context.Context) bool {
	p, ok := peer.FromContext(ctx)
	if !ok {
		return false
	}
	_, ok = p.Addr.(copyAddr)
	return ok
}

// copyConn is the connection to another copy's gRPC server.
func (g *grpcHost) copyConn(to string) (*grpc.ClientConn, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := "copy " + to
	if c := g.conns[key]; c != nil {
		return c, nil
	}
	c, err := grpc.NewClient("passthrough:///"+to, grpc.WithTransportCredentials(insecure.NewCredentials()), // (copynet.go encrypts)
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
			return g.copies.net.dial(to, forGRPC, time.Second)
		}),
		grpc.WithConnectParams(grpc.ConnectParams{Backoff: backoff.Config{BaseDelay: 50 * time.Millisecond, Multiplier: 1.5, Jitter: 0.2, MaxDelay: 500 * time.Millisecond}, MinConnectTimeout: time.Second}))
	if err == nil {
		g.conns[key] = c
	}
	return c, err
}

// forward has copy `to` answer a request for m, whose message is in.
func (g *grpcHost) forward(ctx context.Context, stream grpc.ServerStream, m *method, in []byte, to string) (bool, error) {
	conn, err := g.copyConn(to)
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	out, err := conn.NewStream(passes(ctx), &grpc.StreamDesc{ServerStreams: true}, m.path, grpc.ForceCodec(rawCodec{}), grpc.MaxCallRecvMsgSize(innerBytes))
	if err != nil {
		return false, err // (nothing was sent)
	}
	if err := out.SendMsg(&in); err != nil && err != io.EOF { // (EOF: RecvMsg says why)
		return true, err
	}
	out.CloseSend()
	if m.streaming {
		if md, err := out.Header(); err == nil && len(md.Get(taken)) > 0 {
			if err := stream.SendHeader(metadata.MD{}); err != nil {
				return true, err
			}
		}
		go func() {
			select {
			case <-g.closing: // (this copy stops)
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	for {
		var msg []byte
		if err := out.RecvMsg(&msg); err == io.EOF {
			return true, nil
		} else if err != nil {
			select {
			case <-g.closing:
				if m.streaming {
					err = status.Error(codes.Unavailable, "the server is stopping")
				}
			default:
			}
			if isStale(out.Trailer()) {
				stream.SetTrailer(metadata.Pairs(staleMark, "1"))
			}
			return len(out.Trailer().Get(notTaken)) == 0, err
		}
		if err := stream.SendMsg(&msg); err != nil {
			return true, err
		}
	}
}

// ---- pages

// errNotSent is why a request wasn't sent: the other copy can't be reached.
type errNotSent struct{ error }

// webTransport carries requests for pages to other copies.
func webTransport(n *copyNet) *http.Transport {
	return &http.Transport{
		DialContext: func(_ context.Context, _, to string) (net.Conn, error) {
			conn, err := n.dial(to, forWeb, time.Second)
			if err != nil {
				return nil, errNotSent{err}
			}
			return conn, nil
		},
		MaxIdleConnsPerHost: 32,
		IdleConnTimeout:     30 * time.Second,
		DisableCompression:  true, // (the browser's own Accept-Encoding goes on)
	}
}

// forwardWeb has copy `to` answer r, whose body is body, and passes its
// answer on to w.
func forwardWeb(ctx context.Context, t *http.Transport, w http.ResponseWriter, r *http.Request, body []byte, to string) (bool, error) {
	out := r.Clone(ctx)
	out.RequestURI = ""
	out.URL.Scheme, out.URL.Host = "http", to
	out.Host = r.Host
	out.Body, out.ContentLength = io.NopCloser(bytes.NewReader(body)), int64(len(body))
	for _, h := range []string{"Connection", "Keep-Alive", "Transfer-Encoding", "Upgrade", "Te", "Trailer"} {
		out.Header.Del(h) // (they are about the connection)
	}
	res, err := t.RoundTrip(out)
	if err != nil {
		var not errNotSent
		// (what asks for a page can be asked again)
		return !errors.As(err, &not) && r.Method != http.MethodGet && r.Method != http.MethodHead, err
	}
	defer res.Body.Close()
	if res.Header.Get(notTaken) != "" {
		return false, errNotLeading
	}
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return true, err
	}
	for k, vs := range res.Header {
		w.Header()[k] = vs
	}
	w.WriteHeader(res.StatusCode)
	w.Write(data)
	return true, nil
}

// tellsCopy is for tests/copies.mjs: each page says which copy answered it.
var tellsCopy = os.Getenv("RAISINSERVE_TELLS_COPY") != ""

// webHandler answers requests for pages: serve does, if this copy leads
// (it returns false, having done nothing, if it doesn't take them after
// all), or if it only reads and has what is asked for (reads.go).
func (c *copies) webHandler(inner bool, serve func(w http.ResponseWriter, r *http.Request, read bool) bool) http.HandlerFunc {
	t := webTransport(c.net)
	if tellsCopy {
		answer := serve
		serve = func(w http.ResponseWriter, r *http.Request, read bool) bool {
			w.Header().Set("Answered-By", c.name)
			return answer(w, r, read)
		}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if !inner && readable(r) && !c.takes() && c.reads.current() {
			r.Body = io.NopCloser(bytes.NewReader(body))
			serve(w, r, true)
			return
		}
		for {
			here, err := c.route(r.Context(), inner, func(ctx context.Context, to string) (bool, error) {
				return forwardWeb(ctx, t, w, r, body, to)
			})
			if here {
				r.Body = io.NopCloser(bytes.NewReader(body))
				if serve(w, r, false) {
					return
				}
				continue
			}
			if err != nil {
				if inner {
					w.Header().Set(notTaken, "1")
				} else if !errors.Is(err, errNotLeading) {
					err = fmt.Errorf("the copy of the server that leads can't be reached: %v", err)
				}
				unavailable(w, err)
			}
			return
		}
	}
}

// unavailable refuses a request for a page that may be answered soon.
func unavailable(w http.ResponseWriter, err error) {
	w.Header().Set("Retry-After", "1")
	http.Error(w, err.Error(), http.StatusServiceUnavailable)
}

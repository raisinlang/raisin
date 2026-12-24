// Command copiesclient places orders with the copies of a server of
// shop.Shop/Place (tests/copies/ledger.ray) while tests/copies.mjs stops them:
//
//	copiesclient ADDR,... PREFIX WORKERS SECONDS [WAIT]
//
// Each worker sends one order after another, each with a customer of its own,
// PREFIX-worker-number. One refused with UNAVAILABLE, or not answered in WAIT
// seconds (3), is sent again, to the next copy, until it is answered. Prints
// each answer, "customer: status", and then, on stderr, how many there were,
// how many times one was sent again, how long the longest took, and within
// what time half of them, and 99 of 100, were answered. (tools/copies/trial.mjs
// uses it too.)
package main

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protowire"
)

type raw struct{}

func (raw) Name() string                  { return "proto" }
func (raw) Marshal(v any) ([]byte, error) { return *v.(*[]byte), nil }
func (raw) Unmarshal(data []byte, v any) error {
	*v.(*[]byte) = append([]byte(nil), data...)
	return nil
}

func main() {
	addrs := strings.Split(os.Args[1], ",")
	workers, _ := strconv.Atoi(os.Args[3])
	seconds, _ := strconv.ParseFloat(os.Args[4], 64)
	patience := 3 * time.Second // how long it waits for an answer
	if len(os.Args) > 5 {
		n, _ := strconv.ParseFloat(os.Args[5], 64)
		patience = time.Duration(n * float64(time.Second))
	}
	var conns []*grpc.ClientConn
	for _, a := range addrs {
		c, err := grpc.NewClient(a, grpc.WithTransportCredentials(insecure.NewCredentials()),
			grpc.WithConnectParams(grpc.ConnectParams{MinConnectTimeout: 500 * time.Millisecond}))
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		conns = append(conns, c)
	}
	end := time.Now().Add(time.Duration(seconds * float64(time.Second)))
	var mu sync.Mutex
	var wg sync.WaitGroup
	total, refused := 0, 0
	var took []time.Duration
	for w := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			at := w % len(conns)
			for k := 0; time.Now().Before(end); k++ {
				customer := fmt.Sprintf("%s-%d-%d", os.Args[2], w, k)
				in := protowire.AppendString(protowire.AppendTag(nil, 1, protowire.BytesType), customer)
				start := time.Now()
				for {
					ctx, cancel := context.WithTimeout(context.Background(), patience)
					var out []byte
					err := conns[at].Invoke(ctx, "/shop.Shop/Place", &in, &out, grpc.ForceCodec(raw{}))
					cancel()
					if err == nil {
						mu.Lock()
						fmt.Printf("%s: %s\n", customer, statusOf(out))
						total++
						took = append(took, time.Since(start))
						mu.Unlock()
						break
					}
					if c := status.Code(err); (c != codes.Unavailable && c != codes.DeadlineExceeded) || time.Since(start) > 20*time.Second {
						fmt.Fprintf(os.Stderr, "%s: %v\n", customer, err)
						os.Exit(1)
					}
					mu.Lock()
					refused++
					mu.Unlock()
					at = (at + 1) % len(conns)
					if at == w%len(conns) {
						time.Sleep(20 * time.Millisecond)
					}
				}
			}
		}()
	}
	wg.Wait()
	slices.Sort(took)
	ms := func(of100 int) float64 {
		if total == 0 {
			return 0
		}
		return float64(took[(total-1)*of100/100].Microseconds()) / 1000
	}
	fmt.Fprintf(os.Stderr, "%d answers, %d sent again, the longest after %.0f ms (half within %.1f ms, 99%% within %.1f ms)\n", total, refused, ms(100), ms(50), ms(99))
}

// statusOf is field 2 of an OrderReply.
func statusOf(m []byte) string {
	for len(m) > 0 {
		num, kind, n := protowire.ConsumeTag(m)
		if n < 0 {
			break
		}
		m = m[n:]
		if num == 2 {
			s, _ := protowire.ConsumeString(m)
			return s
		}
		if n = protowire.ConsumeFieldValue(num, kind, m); n < 0 {
			break
		}
		m = m[n:]
	}
	return "?"
}

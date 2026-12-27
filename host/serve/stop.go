// Whether the server can take requests, for load balancers (the standard
// service grpc.health.v1.Health), and stopping it without failing those that
// it has taken (EXTENSIONS.md, "gRPC").
package main

import (
	"context"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

// healthServer is grpc-go's, whose Watch ends when the server stops
// (closing): it would keep the server open as long as its client stays.
type healthServer struct {
	*health.Server
	closing chan struct{}
}

type watching struct {
	healthpb.Health_WatchServer
	ctx context.Context
}

func (w watching) Context() context.Context { return w.ctx }

func (h healthServer) Watch(req *healthpb.HealthCheckRequest, stream healthpb.Health_WatchServer) error {
	ctx, cancel := context.WithCancel(stream.Context())
	defer cancel()
	go func() {
		select {
		case <-h.closing:
			cancel()
		case <-ctx.Done():
		}
	}()
	return h.Server.Watch(req, watching{stream, ctx})
}

// leaderService is the name that a health check asks for the copy of the
// server that leads.
const leaderService = "raisin.leader"

// tellHealth says which services are served: "" (the server) and those of
// the methods that the program answers now (a rollback may change them). One
// of several copies of the server serves them while it, or another that it
// passes them on to, leads. Under the lock.
func (g *grpcHost) tellHealth() {
	now := map[string]bool{"": true}
	for _, m := range g.served {
		now[m.service] = true
	}
	for s := range g.told {
		if !now[s] {
			g.health.SetServingStatus(s, healthpb.HealthCheckResponse_NOT_SERVING)
		}
	}
	served := healthpb.HealthCheckResponse_SERVING
	if g.copies != nil && !g.leads() {
		g.health.SetServingStatus(leaderService, healthpb.HealthCheckResponse_NOT_SERVING)
		if !g.copies.reaches() {
			served = healthpb.HealthCheckResponse_NOT_SERVING
		}
	} else if g.copies != nil {
		g.health.SetServingStatus(leaderService, served)
	}
	for s := range now {
		g.health.SetServingStatus(s, served)
		g.told[s] = true
	}
}

// drain stops gs: no request is taken any more, those taken are answered
// (which may take calls to other servers, whose replies the program gets
// too), and then the streams end. It gives up at the time limit.
func (g *grpcHost) drain(gs *grpc.Server, limit time.Time) {
	g.health.Shutdown() // (NOT_SERVING, from now on)
	stopped := make(chan struct{})
	if gs == nil {
		close(stopped)
	} else {
		go func() { gs.GracefulStop(); close(stopped) }()
	}
	g.idle(limit)
	close(g.closing)
	select {
	case <-stopped:
	case <-time.After(max(time.Until(limit), time.Second)):
		gs.Stop()
	}
}

// quiet says whether every request has its answer, and every call its reply.
func (g *grpcHost) quiet() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.busy == 0
}

// idle waits, until limit, for the requests to be answered and the calls to
// be replied to.
func (g *grpcHost) idle(limit time.Time) {
	for time.Now().Before(limit) {
		if g.quiet() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// tellsHealth says so for a server that passes all requests on to the one group
// (groups.one): those services are served as long as a copy leads that it
// reaches, and leaderService while that is its own.
func (g *groups) tellsHealth() {
	said := map[string]bool{}
	var led time.Time // when one led last
	for ; ; time.Sleep(50 * time.Millisecond) {
		select {
		case <-g.closing:
			return
		default:
		}
		at := g.cluster.ledBy(1)
		if at != "" {
			led = time.Now()
		}
		serves := time.Since(led) < holding // (requests wait as long)
		now := map[string]bool{"": serves, leaderService: at == g.cluster.name}
		for _, m := range g.routes.Load().methods {
			now[m.service] = serves
		}
		for service := range said {
			if _, ok := now[service]; !ok {
				now[service] = false
			}
		}
		for service, is := range now {
			if was, ok := said[service]; !ok || was != is {
				said[service] = is
				as := healthpb.HealthCheckResponse_NOT_SERVING
				if is {
					as = healthpb.HealthCheckResponse_SERVING
				}
				g.health.SetServingStatus(service, as)
			}
		}
	}
}

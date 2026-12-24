// Command healthclient asks a gRPC server for its health, as a load balancer
// does (grpc.health.v1.Health), for tests/grpc_stop.sh:
//
//	healthclient ADDR [SERVICE]         prints the status (SERVING, ...) or the error's code
//	healthclient --watch ADDR [SERVICE] prints each, until the server ends it
package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/status"
)

func main() {
	args := os.Args[1:]
	watch := len(args) > 0 && args[0] == "--watch"
	if watch {
		args = args[1:]
	}
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: healthclient [--watch] ADDR [SERVICE]")
		os.Exit(2)
	}
	req := &healthpb.HealthCheckRequest{}
	if len(args) > 1 {
		req.Service = args[1]
	}
	conn, err := grpc.NewClient(args[0], grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	client := healthpb.NewHealthClient(conn)
	if !watch {
		res, err := client.Check(ctx, req)
		if err != nil {
			fmt.Println(status.Code(err))
			return
		}
		fmt.Println(res.Status)
		return
	}
	stream, err := client.Watch(ctx, req)
	for err == nil {
		var res *healthpb.HealthCheckResponse
		if res, err = stream.Recv(); err == nil {
			fmt.Println(res.Status)
		}
	}
	fmt.Println("ended:", status.Code(err))
}

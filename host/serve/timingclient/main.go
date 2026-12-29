// Command timingclient times orders of the exchange (examples/exchange) over
// gRPC, one at a time, for tools/exchange_times.mjs:
//
//	timingclient ADDR BOOK ORDERS [GAP]
//
// It asks for ANN's reports (a stream, read until the end), puts BOOK orders
// in the book (ANN buys below 9, BOB sells above 11: none trades), then
// places 3 × ORDERS more: trades to warm up (BOB sells 1 at 8.5, which ANN's
// best buy takes), rests (ANN buys 1 below 6, which stays) and trades again.
// Prints a line for each order, as raisinserve answers them, in order: what
// it was (fill, warm, rest, trade) and how long its answer took, in ms.
// GAP: so many ms between a timed order's answer and the next (default 0):
// each comes to a server that is done with the one before.
package main

import (
	"bufio"
	"context"
	"fmt"
	"math"
	"math/rand"
	"os"
	"strconv"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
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
	if len(os.Args) != 4 && len(os.Args) != 5 {
		fmt.Fprintln(os.Stderr, "usage: timingclient ADDR BOOK ORDERS [GAP]")
		os.Exit(2)
	}
	gap := time.Duration(0)
	if len(os.Args) == 5 {
		ms, err := strconv.ParseFloat(os.Args[4], 64)
		if err != nil || ms < 0 {
			fmt.Fprintln(os.Stderr, "timingclient: GAP: want a number of ms")
			os.Exit(2)
		}
		gap = time.Duration(ms * float64(time.Millisecond))
	}
	book, err1 := strconv.Atoi(os.Args[2])
	orders, err2 := strconv.Atoi(os.Args[3])
	if err1 != nil || err2 != nil || book < 0 || orders <= 0 {
		fmt.Fprintln(os.Stderr, "timingclient: BOOK and ORDERS: want numbers")
		os.Exit(2)
	}
	conn, err := grpc.NewClient(os.Args[1], grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		fail(err)
	}
	// ANN's reports, as a client of the exchange would read them
	logon := protowire.AppendString(protowire.AppendTag(nil, 49, protowire.BytesType), "ANN")
	desc := &grpc.StreamDesc{StreamName: "Reports", ServerStreams: true}
	reports, err := conn.NewStream(context.Background(), desc, "/fix.Exchange/Reports", grpc.ForceCodec(raw{}))
	if err != nil {
		fail(err)
	}
	if err := reports.SendMsg(&logon); err != nil {
		fail(err)
	}
	reports.CloseSend()
	if _, err := reports.Header(); err != nil { // (it was taken)
		fail(err)
	}
	go func() {
		for {
			var m []byte
			if reports.RecvMsg(&m) != nil {
				return
			}
		}
	}()

	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	n := 0
	place := func(what, client string, sell bool, qty uint64, price float64) {
		n++
		in := order(client, fmt.Sprintf("O%d", n), sell, qty, price)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		var reply []byte
		start := time.Now()
		err := conn.Invoke(ctx, "/fix.Exchange/Enter", &in, &reply, grpc.ForceCodec(raw{}))
		took := time.Since(start)
		if err != nil {
			out.Flush()
			fail(fmt.Errorf("order %d (%s): %v", n, what, err))
		}
		fmt.Fprintf(out, "%s %.3f\n", what, float64(took.Nanoseconds())/1e6)
		if what == "rest" || what == "trade" {
			time.Sleep(gap)
		}
	}
	for i := range book {
		if i%2 == 1 {
			place("fill", "ANN", false, 1000000, 9-float64(i%100)/1000)
		} else {
			place("fill", "BOB", true, 1000000, 11+float64(i%100)/1000)
		}
	}
	for range orders {
		place("warm", "BOB", true, 1, 8.5)
	}
	for range orders {
		place("rest", "ANN", false, 1, 5+math.Round(rand.Float64()*100)/100)
	}
	for range orders {
		place("trade", "BOB", true, 1, 8.5)
	}
}

func fail(err error) {
	fmt.Fprintf(os.Stderr, "timingclient: %v\n", err)
	os.Exit(1)
}

// order is a NewOrderSingle (examples/exchange/fix.proto) of ACME, a limit.
func order(client, id string, sell bool, qty uint64, price float64) []byte {
	side := uint64(1)
	if sell {
		side = 2
	}
	var m []byte
	text := func(field protowire.Number, v string) {
		m = protowire.AppendString(protowire.AppendTag(m, field, protowire.BytesType), v)
	}
	number := func(field protowire.Number, v uint64) {
		m = protowire.AppendVarint(protowire.AppendTag(m, field, protowire.VarintType), v)
	}
	text(49, client)
	text(11, id)
	text(55, "ACME")
	number(54, side)
	text(60, "20261223-21:30:00")
	number(38, qty)
	number(40, 2)
	return protowire.AppendFixed64(protowire.AppendTag(m, 44, protowire.Fixed64Type), math.Float64bits(price))
}

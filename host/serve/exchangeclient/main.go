// Command exchangeclient places orders with servers of the exchange
// (examples/exchange) for tools/groups/trial.mjs:
//
//	exchangeclient ADDR,... PREFIX WORKERS SECONDS WAIT SYMBOL,... STEP
//
// Each worker has one order under way at a time: a sell, and then a buy that
// takes it. Worker w trades in the symbols w, w + STEP, w + 2 STEP, ... of the
// list, so that all of them are of one group if the list is made so. It sends to each
// server in turn. An order that is refused with UNAVAILABLE, or not answered in WAIT
// seconds, may have been taken: the next one has another number. Its server gets no
// more from that worker for a second, while there are others.
//
// Prints a line for each order: its number (PREFIX-worker-n), when its answer
// came, in ms since the start, how long that took, and "ok" or why it was refused.
package main

import (
	"bufio"
	"context"
	"fmt"
	"math"
	"os"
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
	if len(os.Args) != 8 {
		fmt.Fprintln(os.Stderr, "usage: exchangeclient ADDR,... PREFIX WORKERS SECONDS WAIT SYMBOL,... STEP")
		os.Exit(2)
	}
	number := func(i int) float64 {
		n, err := strconv.ParseFloat(os.Args[i], 64)
		if err != nil || n <= 0 {
			fmt.Fprintf(os.Stderr, "exchangeclient: %s: want a number\n", os.Args[i])
			os.Exit(2)
		}
		return n
	}
	prefix, workers, step := os.Args[2], int(number(3)), int(number(7))
	seconds, wait := time.Duration(number(4)*float64(time.Second)), time.Duration(number(5)*float64(time.Second))
	symbols := strings.Split(os.Args[6], ",")
	var conns []*grpc.ClientConn
	for _, a := range strings.Split(os.Args[1], ",") {
		c, err := grpc.NewClient(a, grpc.WithTransportCredentials(insecure.NewCredentials()),
			grpc.WithConnectParams(grpc.ConnectParams{MinConnectTimeout: 500 * time.Millisecond}))
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		conns = append(conns, c)
	}
	began := time.Now()
	out := bufio.NewWriter(os.Stdout)
	var mu sync.Mutex // out's
	var wg sync.WaitGroup
	for w := range workers {
		wg.Go(func() {
			at := w
			away := make([]time.Time, len(conns)) // until when each server is left out
			for k := 0; time.Since(began) < seconds; k++ {
				id := fmt.Sprintf("%s-%d-%d", prefix, w, k)
				symbol := symbols[(w+step*(k/2))%len(symbols)]
				in := order(fmt.Sprintf("C%d", w), id, symbol, k%2 == 0)
				start := time.Now()
				for range conns {
					if at++; start.After(away[at%len(conns)]) {
						break
					}
				}
				ctx, cancel := context.WithTimeout(context.Background(), wait)
				var reply []byte
				err := conns[at%len(conns)].Invoke(ctx, "/fix.Exchange/Enter", &in, &reply, grpc.ForceCodec(raw{}))
				cancel()
				said := "ok"
				c := status.Code(err)
				if err != nil {
					said = c.String()
				}
				mu.Lock()
				fmt.Fprintf(out, "%s %.1f %.1f %s\n", id, ms(time.Since(began)), ms(time.Since(start)), said)
				mu.Unlock()
				if err != nil && c != codes.Unavailable && c != codes.DeadlineExceeded {
					fmt.Fprintf(os.Stderr, "%s: %v\n", id, err)
					mu.Lock()
					out.Flush()
					os.Exit(1)
				} else if err != nil {
					away[at%len(conns)] = time.Now().Add(time.Second)
					time.Sleep(20 * time.Millisecond)
				}
			}
		})
	}
	wg.Wait()
	out.Flush()
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// order is a NewOrderSingle (examples/exchange/fix.proto): 10 at 9.5.
func order(client, id, symbol string, sell bool) []byte {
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
	text(55, symbol)
	number(54, side)
	text(60, "20261223-21:30:00")
	number(38, 10)
	number(40, 2)
	return protowire.AppendFixed64(protowire.AppendTag(m, 44, protowire.Fixed64Type), math.Float64bits(9.5))
}

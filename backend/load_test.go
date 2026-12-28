package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The Node harness owns the mock origins. Run the fixed-request clients in
// an independent process so clients and origins do not share an event loop.
// No test endpoints or harness flags are linked into the release binary.
type loadRequest struct {
	N, Parallel, Port, Status, Size  int
	SocketPath, Path, Method, Digest string
	Headers                          map[string]string
	Body                             []byte
	Stream                           bool
}

func TestLoadDriver(t *testing.T) {
	root := os.Getenv("PARITY_LOAD_DIR")
	if root == "" {
		t.Skip("started by test/go-parity.mjs")
	}
	clients := make(map[string]*http.Client)
	defer func() {
		for _, c := range clients {
			c.CloseIdleConnections()
		}
	}()
	in, out := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var q loadRequest
		if err := in.Decode(&q); errors.Is(err, io.EOF) {
			return
		} else if err != nil {
			t.Fatal(err)
		}
		if q.N < 1 || q.Parallel < 1 || q.Parallel > 128 || q.N > 1e6 || q.Size < 0 || q.Size > 8*MiB || !strings.HasPrefix(q.Path, "/") {
			t.Fatal("invalid test request")
		}
		addr, network := "127.0.0.1:"+strconv.Itoa(q.Port), "tcp"
		if q.SocketPath != "" {
			rel, err := filepath.Rel(root, q.SocketPath)
			if err != nil || !filepath.IsLocal(rel) || filepath.Base(rel) != "login.sock" {
				t.Fatal("invalid fixture socket")
			}
			network, addr = "unix", q.SocketPath
		} else if q.Port < 1 || q.Port > 65535 {
			t.Fatal("invalid fixture port")
		}
		client := clients[addr]
		if client == nil {
			client = &http.Client{
				Transport: &http.Transport{
					DisableCompression: true, MaxIdleConnsPerHost: 128,
					DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
						return (&net.Dialer{}).DialContext(ctx, network, addr)
					},
				},
				Timeout:       25 * time.Second,
				CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			}
			clients[addr] = client
		}
		if err := out.Encode(q.measure(client)); err != nil {
			t.Fatal(err)
		}
	}
}

var issuedStream = regexp.MustCompile(`^\{"url":"/media/[\w-]{32}/0\.mp4"\}$`)

func (q loadRequest) measure(client *http.Client) object {
	var cursor atomic.Int64
	var group sync.WaitGroup
	durations, headers := make([]time.Duration, q.N), make([]time.Duration, q.N)
	target := "http://127.0.0.1:" + strconv.Itoa(q.Port) + q.Path
	expected, _ := hex.DecodeString(q.Digest)
	start := time.Now()
	for range q.Parallel {
		group.Go(func() {
			data := make([]byte, q.Size+1)
			for {
				i := int(cursor.Add(1)) - 1
				if i >= q.N {
					return
				}
				begin := time.Now()
				req, err := http.NewRequest(q.Method, target, bytes.NewReader(q.Body))
				if err != nil {
					continue
				}
				req.Header.Set("User-Agent", "")
				for k, v := range q.Headers {
					switch k {
					case "host":
						req.Host = v
					case "content-length": // net/http uses the bytes.Reader length
					default:
						req.Header.Set(k, v)
					}
				}
				r, err := client.Do(req)
				if err != nil {
					continue
				}
				first := time.Since(begin)
				n, err := io.ReadFull(r.Body, data)
				r.Body.Close()
				elapsed := time.Since(begin)
				if n != q.Size || r.StatusCode != q.Status || (err != io.EOF && err != io.ErrUnexpectedEOF) {
					continue
				}
				if q.Stream {
					// Compare the complete reply after validating the one random field.
					if !issuedStream.Match(data[:n]) {
						continue
					}
					const prefix = `{"url":"/media/`
					clear(data[len(prefix) : len(prefix)+32])
				}
				sum := sha256.Sum256(data[:n])
				if !bytes.Equal(sum[:], expected) {
					continue
				}
				durations[i], headers[i] = elapsed, first
			}
		})
	}
	group.Wait()
	elapsed := time.Since(start)
	slices.Sort(durations)
	slices.Sort(headers)
	failed, _ := slices.BinarySearch(durations, time.Nanosecond)
	ok := q.N - failed
	pct := func(ds []time.Duration, percent int) float64 {
		if ok == 0 {
			return 0
		}
		return float64(ds[failed+(ok*percent+99)/100-1]) / float64(time.Millisecond)
	}
	return object{"n": q.N, "ok": ok, "failures": failed, "bytes": q.Size * ok, "rps": float64(ok) / elapsed.Seconds(),
		"p50": pct(durations, 50), "p95": pct(durations, 95), "p99": pct(durations, 99), "ttfb95": pct(headers, 95)}
}

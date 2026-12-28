package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// Windows does not support exec.Cmd.ExtraFiles. Use the browser's ephemeral
// loopback endpoint from this launch's private profile directory.
type chromeSocket struct{ *websocket.Conn }

func (c chromeSocket) close()                  { c.Close() }
func (c chromeSocket) read() ([]byte, error)   { _, data, e := c.ReadMessage(); return data, e }
func (c chromeSocket) write(data []byte) error { return c.WriteMessage(websocket.TextMessage, data) }
func startChrome(ctx context.Context, cmd *exec.Cmd, dir string) (protocol, error) {
	cmd.Args = append(cmd.Args, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", "about:blank")
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	valid := regexp.MustCompile(`^\d{1,5}\r?\n/devtools/browser/[0-9a-fA-F-]+$`)
	for {
		select {
		case <-ctx.Done():
			cmd.Process.Kill()
			cmd.Wait()
			return nil, errors.New("Chromium 启动超时")
		case <-tick.C:
			b, e := os.ReadFile(filepath.Join(dir, "DevToolsActivePort"))
			if e != nil {
				continue
			}
			addr := strings.TrimSpace(string(b))
			if !valid.MatchString(addr) {
				continue
			}
			port, path, _ := strings.Cut(addr, "\n")
			conn, _, err := (&websocket.Dialer{}).DialContext(ctx, "ws://127.0.0.1:"+strings.TrimSpace(port)+path, nil)
			if err == nil {
				conn.SetReadLimit(4 * MiB)
				return chromeSocket{conn}, nil
			}
		}
	}
}

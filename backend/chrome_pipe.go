//go:build !windows

package main

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
)

// Chromium uses inherited descriptors 3 and 4. No debugging TCP listener
// is needed, and closing either end terminates the isolated browser.
type chromePipe struct {
	in, out *os.File
	scanner *bufio.Scanner
}

func (p *chromePipe) close()               { p.in.Close(); p.out.Close() }
func (p *chromePipe) write(b []byte) error { _, e := p.out.Write(append(b, 0)); return e }
func (p *chromePipe) read() ([]byte, error) {
	if !p.scanner.Scan() {
		return nil, io.EOF
	}
	return p.scanner.Bytes(), nil
}

func startChrome(_ context.Context, cmd *exec.Cmd, _ string) (protocol, error) {
	input, out, e := os.Pipe()
	if e != nil {
		return nil, e
	}
	defer input.Close()
	in, output, e := os.Pipe()
	if e != nil {
		out.Close()
		return nil, e
	}
	defer output.Close()
	pipe := &chromePipe{in, out, bufio.NewScanner(in)}
	pipe.scanner.Buffer(make([]byte, 4096), 4*MiB)
	pipe.scanner.Split(func(data []byte, eof bool) (int, []byte, error) {
		if i := bytes.IndexByte(data, 0); i >= 0 {
			return i + 1, data[:i], nil
		}
		if eof {
			return 0, nil, io.EOF
		}
		return 0, nil, nil
	})
	cmd.ExtraFiles = []*os.File{input, output}
	cmd.Args = append(cmd.Args, "--remote-debugging-pipe", "about:blank")
	if e = cmd.Start(); e != nil {
		pipe.close()
		return nil, e
	}
	return pipe, nil
}

package main

import (
	"encoding/json"
	"io/fs"
	"maps"
	"math"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/process"
)

// Samples are shared across private dashboard clients. Never return socket
// paths, raw environment values, process arguments or credentials.
type serviceMonitor struct {
	dir, build                   string
	proc                         *process.Process
	mu                           sync.Mutex
	sampled                      time.Time
	hostTotal, hostIdle, cpuTime float64
	cached                       object
}

var launched = time.Now()

func (m *serviceMonitor) init(dir string, web fs.FS) {
	m.dir = dir
	m.build = "开发环境"
	if web != nil {
		if b, e := fs.ReadFile(web, "version.json"); e == nil {
			var v struct{ Version, Hash string }
			if json.Unmarshal(b, &v) == nil && v.Version != "" && v.Hash != "" {
				m.build = v.Version + " · " + v.Hash
			}
		}
	}
	m.proc, _ = process.NewProcess(int32(os.Getpid()))
	m.sample()
}

func cgroupBytes(file string) any {
	b, e := os.ReadFile(filepath.Join("/sys/fs/cgroup", file))
	if e != nil {
		return nil
	}
	v, e := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64)
	if e != nil || v == 0 {
		return nil
	}
	return v
}

func (m *serviceMonitor) sample() object {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	elapsed := now.Sub(m.sampled).Seconds()
	if m.cached != nil && elapsed < 1 {
		return maps.Clone(m.cached)
	}
	result := object{"build": m.build, "runtime": "Go " + strings.TrimPrefix(runtime.Version(), "go"),
		"cores": runtime.NumCPU(), "cpu": 0, "hostCpu": 0, "load": [3]float64{}, "memory": cgroupBytes("memory.current"), "limit": cgroupBytes("memory.max")}
	if rows, e := cpu.Times(false); e == nil && len(rows) > 0 {
		t := rows[0]
		total := t.Idle + t.User + t.Nice + t.System + t.Irq
		if !m.sampled.IsZero() && total > m.hostTotal {
			result["hostCpu"] = min(100, max(0, math.Round(100*(1-(t.Idle-m.hostIdle)/(total-m.hostTotal)))))
		}
		m.hostTotal, m.hostIdle = total, t.Idle
	}
	if m.proc != nil {
		if times, e := m.proc.Times(); e == nil {
			used := times.User + times.System
			if !m.sampled.IsZero() {
				result["cpu"] = max(0, math.Round((used-m.cpuTime)*100/elapsed))
			}
			m.cpuTime = used
		}
		if info, e := m.proc.MemoryInfo(); e == nil {
			result["rss"] = info.RSS
		}
	}
	if v, e := load.Avg(); e == nil {
		result["load"] = [3]float64{v.Load1, v.Load5, v.Load15}
	}
	if v, e := mem.VirtualMemory(); e == nil {
		result["total"], result["free"] = v.Total, v.Free
	}
	if v, e := disk.Usage(m.dir); e == nil {
		result["disk"], result["available"] = v.Total, v.Free
	}
	m.cached, m.sampled = result, now
	return maps.Clone(result)
}

func probeSocket(dir, name string) any {
	if dir == "" {
		return nil
	}
	c, e := net.DialTimeout("unix", filepath.Join(dir, name), 1200*time.Millisecond)
	if e != nil {
		return false
	}
	c.Close()
	return true
}

func (m *serviceMonitor) health() (object, error) {
	run := os.Getenv("KAZUMI_RUN_DIR")
	ai := ""
	if os.Getenv("KAZUMI_AI") == "1" {
		ai = os.Getenv("KAZUMI_AI_DIR")
	}
	var web, verify, ask any
	var checks sync.WaitGroup
	checks.Go(func() { web = probeSocket(run, "web.sock") })
	checks.Go(func() { verify = probeSocket(run, "verify.sock") })
	checks.Go(func() { ask = probeSocket(ai, "ask.sock") })
	result := m.sample()
	info, e := os.Stat(filepath.Join(m.dir, "members.sqlite"))
	checks.Wait()
	if e != nil {
		return nil, e
	}
	result["dbSize"] = info.Size()
	result["uptime"] = time.Since(launched).Seconds()
	result["web"], result["verify"], result["ask"] = web, verify, ask
	return result, nil
}

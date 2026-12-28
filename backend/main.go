package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	assets "kazumi/web"
)

type webFiles struct {
	fs.FS
	root *os.Root
}

func (f webFiles) Close() error {
	if f.root != nil {
		return f.root.Close()
	}
	return nil
}

func openWeb(dir string) (webFiles, error) {
	if dir == "" && assets.Web != nil {
		return webFiles{FS: assets.Web}, nil
	}
	root, e := os.OpenRoot(first(dir, "dist"))
	if e != nil {
		return webFiles{}, errors.New("找不到网页构建目录，请先构建前端")
	}
	return webFiles{FS: root.FS(), root: root}, nil
}

func newApp(c config, dist, proxy string, ask *askGate) (*app, error) {
	n, e := newNetwork(proxy)
	if e != nil {
		return nil, e
	}
	idx, e := loadIndex()
	if e != nil {
		return nil, fmt.Errorf("无法加载服务端索引: %w", e)
	}
	root, e := openWeb(dist)
	if e != nil {
		return nil, e
	}
	a := &app{config: c, net: n, files: root, index: idx, ask: ask}
	// DLNA targets are explicitly verified private devices and have their own pool.
	a.cast.rt = transport()
	a.resolver.net = n
	return a, nil
}

func siteOrigin(value string) error {
	u, e := publicURL(value)
	if e != nil || u.Scheme != "https" || "https://"+u.Host != value {
		return errors.New("KAZUMI_PUBLIC_ORIGIN 必须是无路径的 HTTPS 站点地址")
	}
	return nil
}

func listenPrivate(path string) (net.Listener, error) {
	if !filepath.IsAbs(path) {
		return nil, errors.New("套接字需要绝对路径")
	}
	if info, e := os.Lstat(path); e == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("套接字路径已被占用")
		}
		conn, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			conn.Close()
			return nil, errors.New("套接字已有服务运行")
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, err
		}
		if e = os.Remove(path); e != nil {
			return nil, e
		}
	}
	l, e := net.Listen("unix", path)
	if e != nil {
		return nil, e
	}
	if e = os.Chmod(path, 0600); e != nil {
		l.Close()
		return nil, e
	}
	return l, nil
}

func healthCheck(origin, dir string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	for name, path := range map[string]string{"login": "/login", "web": "/version.json"} {
		t := unixTransport(filepath.Join(dir, name+".sock"))
		req, _ := http.NewRequestWithContext(ctx, "GET", "http://localhost"+path, nil)
		req.Host = strings.TrimPrefix(origin, "https://")
		req.Header.Set("X-Forwarded-Proto", "https")
		res, e := t.RoundTrip(req)
		if e != nil {
			return e
		}
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
		t.CloseIdleConnections()
		if res.StatusCode != 200 {
			return fmt.Errorf("%s 健康检查异常 (%d)", name, res.StatusCode)
		}
	}
	return nil
}

func (a *app) prewarm(ctx context.Context) {
	for ctx.Err() == nil {
		day := dayNumber(time.Now())
		a.daily(ctx, day, false)
		next := time.Unix(int64(day+1)*86400-8*3600, 100*int64(time.Millisecond))
		select {
		case <-time.After(time.Until(next)):
		case <-ctx.Done():
			return
		}
	}
}

// On Apple Silicon the local player shares the machine with the server.
// Extra scheduler threads cost more than they save on short, concurrent
// requests. Leave explicit tuning and container CPU limits alone.
func configureParallelism() {
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" &&
		os.Getenv("GOMAXPROCS") == "" && runtime.GOMAXPROCS(0) > 3 {
		runtime.GOMAXPROCS(3)
	}
}

func run() error {
	configureParallelism()
	cloud := flag.Bool("cloud", false, "仅启动 HTTPS 网关后的业务服务")
	login := flag.Bool("login", false, "通过私有 Unix 套接字提供登录和业务服务")
	lan := flag.Bool("lan", false, "在指定的私有 IPv4 地址启动 HTTPS 配对")
	dist := flag.String("dist", "", "覆盖内置网页或默认 dist 目录")
	health := flag.Bool("healthcheck", false, "检查登录和业务套接字")
	prewarm := flag.Bool("prewarm", true, "在账号版启动后预热每日精选")
	flag.Parse()
	if *cloud && *login || *lan && (*login || *cloud) {
		return errors.New("请选择一种服务模式")
	}
	port, e := strconv.Atoi(first(os.Getenv("PORT"), "4173"))
	if e != nil || port < 1 || port > 65535 {
		return errors.New("端口无效")
	}
	c := config{official: os.Getenv("KAZUMI_CATALOG") == "official",
		dandanID: os.Getenv("DANDANAPI_APPID"), dandanKey: os.Getenv("DANDANAPI_KEY"),
		tmdb: os.Getenv("TMDB_READ_TOKEN"), fanart: os.Getenv("FANART_API_KEY")}
	host := "127.0.0.1"
	dir := os.Getenv("KAZUMI_RUN_DIR")
	profiles, socket := "", ""
	if *login || *cloud || *health {
		c.origin = os.Getenv("KAZUMI_PUBLIC_ORIGIN")
		if e = siteOrigin(c.origin); e != nil {
			return e
		}
		if *health {
			return healthCheck(c.origin, dir)
		}
		socket = os.Getenv("KAZUMI_SOCKET")
		if *login {
			if !filepath.IsAbs(dir) {
				return errors.New("KAZUMI_RUN_DIR 必须是私有目录的绝对路径")
			}
			if e = privateDir(dir); e != nil {
				return e
			}
			profiles = os.Getenv("KAZUMI_PROFILE_DIR")
			if !filepath.IsAbs(profiles) {
				return errors.New("请配置独立的私有资料目录")
			}
			if e = privateDir(profiles); e != nil {
				return e
			}
			socket = filepath.Join(dir, "web.sock")
		}
		c.unix = socket != ""
	} else if *lan {
		host = os.Getenv("KAZUMI_LAN")
		if !privateIPv4(host) || os.Getenv("KAZUMI_CERT") == "" || os.Getenv("KAZUMI_KEY") == "" {
			return errors.New("局域网模式需要本机私有 IPv4 地址 KAZUMI_LAN、证书 KAZUMI_CERT 和私钥 KAZUMI_KEY")
		}
		c.pair = newPairing(host, port)
	}
	var ask *askGate
	if os.Getenv("KAZUMI_AI") == "1" && !*lan {
		aiDir := first(os.Getenv("KAZUMI_AI_DIR"), ".local/ai")
		ask, e = newAsk(filepath.Join(aiDir, "ask.sock"), profiles, os.Getenv("KAZUMI_AI_SECRET"))
		if e != nil {
			return e
		}
	}
	a, e := newApp(c, *dist, os.Getenv("KAZUMI_HTTP_PROXY"), ask)
	if e != nil {
		return e
	}
	defer a.files.Close()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	var servers []*http.Server
	result := make(chan error, 3)
	start := func(l net.Listener, handler http.Handler) {
		server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 70 * time.Second, MaxHeaderBytes: 32 * 1024}
		if service, ok := handler.(*app); ok && service.ops != nil {
			l = service.ops.trackWeb(server, l)
		}
		servers = append(servers, server)
		go func() { result <- server.Serve(l) }()
	}
	var listener net.Listener
	if socket != "" {
		listener, e = listenPrivate(socket)
	} else {
		listener, e = net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	}
	if e != nil {
		return e
	}
	defer listener.Close()
	if *login {
		gate, e := newLogin(c.origin, filepath.Join(dir, "verify.sock"), profiles, os.Getenv("KAZUMI_PROFILE_RENAME"), ask)
		if e != nil {
			return e
		}
		l, e := listenPrivate(filepath.Join(dir, "login.sock"))
		if e != nil {
			return e
		}
		defer l.Close()
		if admin := os.Getenv("KAZUMI_ADMIN_DIR"); admin != "" {
			listener, dashboard, err := gate.openAdmin(admin, os.Getenv("KAZUMI_GATEWAY_USERS"), a.files)
			if err != nil {
				return err
			}
			a.ops = dashboard.store
			defer dashboard.store.db.Close()
			stopCounters := a.ops.startCounters()
			defer stopCounters()
			defer listener.Close()
			start(listener, dashboard)
		}
		start(l, gate)
	}
	if *lan {
		cert, e := tls.LoadX509KeyPair(os.Getenv("KAZUMI_CERT"), os.Getenv("KAZUMI_KEY"))
		if e != nil {
			return e
		}
		listener = tls.NewListener(listener, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
	}
	start(listener, a)
	switch {
	case a.cloud():
		fmt.Println("Kazumi ·", c.origin)
		if *prewarm {
			go a.prewarm(ctx)
		}
	case *lan:
		fmt.Println("Kazumi ·", c.pair.origin+"/")
		code := c.pair.code
		fmt.Println("本机配对码 ·", code[:4], code[4:8], code[8:12], code[12:], "· 仅在受信任的私人设备上输入，关闭服务后失效")
	default:
		fmt.Println("Kazumi · http://" + listener.Addr().String() + "/")
	}
	select {
	case <-ctx.Done():
	case e = <-result:
		cancel()
	}
	stop, finish := context.WithTimeout(context.Background(), 5*time.Second)
	defer finish()
	for _, s := range servers {
		if s.Shutdown(stop) != nil {
			s.Close()
		}
	}
	return e
}

func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}

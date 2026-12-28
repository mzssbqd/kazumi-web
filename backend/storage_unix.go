//go:build linux || darwin

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// Commit with a single rename syscall. The destination may never be a
// directory. The kernel checks this atomically, so we don't need a preceding
// Lstat on the destination (os.Rename also supports moving directories).
func replaceFile(from, to string) error {
	for {
		if err := unix.Rename(from, to); err != unix.EINTR {
			return err
		}
	}
}

func privateDir(path string) error {
	var st unix.Stat_t
	err := unix.Lstat(path, &st)
	if err == unix.ENOENT {
		if err = os.MkdirAll(path, 0700); err != nil {
			return err
		}
		err = unix.Lstat(path, &st)
	}
	if err != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Mode&0077 != 0 || int(st.Uid) != os.Getuid() {
		return fail(500, "请为服务器配置私有资料目录")
	}
	return nil
}

type fileStamp struct {
	inode   uint64
	size    int64
	changed unix.Timespec
}

func privateFile(path string, maxBytes int64) (*os.File, fileStamp, error) {
	f, e := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if e != nil {
		return nil, fileStamp{}, e
	}
	var st unix.Stat_t
	if unix.Fstat(int(f.Fd()), &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Mode&0077 != 0 || st.Size > maxBytes || int(st.Uid) != os.Getuid() {
		f.Close()
		return nil, fileStamp{}, fail(500, "服务器资料文件异常，已停止读写")
	}
	return f, fileStamp{uint64(st.Ino), st.Size, st.Ctim}, nil
}

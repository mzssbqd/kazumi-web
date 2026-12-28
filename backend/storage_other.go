//go:build !linux && !darwin

package main

import "os"

// Local playback works without Unix permissions. Do not enable the private
// account store when its owner and no-follow checks cannot be guaranteed.
type fileStamp struct{ size int64 }

func replaceFile(string, string) error                       { return privateDir("") }
func privateDir(string) error                                { return fail(500, "账号服务需要 Linux 或 macOS 私有目录") }
func privateFile(string, int64) (*os.File, fileStamp, error) { return nil, fileStamp{}, privateDir("") }

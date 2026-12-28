//go:build webui

package assets

import (
	"embed"
	"io/fs"
)

// The local build is portable. Embed only the frontend build output.
//
//go:embed dist
var dist embed.FS

func init() {
	var err error
	Web, err = fs.Sub(dist, "dist")
	if err != nil {
		panic(err)
	}
}

// Package assets shares the checked-in data and login page with the Go server.
package assets

import (
	"embed"
	"io/fs"
)

//go:embed server/join.js server/admin.html server/admin.css server/admin.js
//go:embed server/bilibili.json server/gamer.json server/iqiyi.json server/login.html server/coast.webp src/data/backgrounds.json src/data/subjects.json src/data/catalog.ts
var Files embed.FS

// Web is populated only in standalone builds. Normal tests and private
// releases use a rooted directory supplied by the release builder.
var Web fs.FS

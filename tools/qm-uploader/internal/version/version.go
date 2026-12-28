// Package version holds the uploader version. The build sets Version with -ldflags -X.
package version

// Version is "dev" for a build that has no release version. A "dev" build never updates itself.
var Version = "dev"

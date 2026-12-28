package app

import (
	"bufio"
	"strings"

	"tigerteam.gg/qm-uploader/internal/api"
)

func newReader(s string) *bufio.Reader { return bufio.NewReader(strings.NewReader(s)) }

func newTestClient(base, token string) (*api.Client, error) { return api.New(base, token, "test") }

package installer

import (
	"cmp"
	"slices"
	"strings"
	"time"
)

// Keep all open and queued commands in addition to the newest settled receipts.
const maxSettledReceipts = 256

func pruneReceipts[R any](receipts map[string]R, eligible func(string, R) (time.Time, bool)) {
	if len(receipts) <= maxSettledReceipts {
		return
	}
	type candidate struct {
		key string
		at  time.Time
	}
	var settled []candidate
	for key, receipt := range receipts {
		if at, ok := eligible(key, receipt); ok {
			settled = append(settled, candidate{key, at})
		}
	}
	if len(settled) <= maxSettledReceipts {
		return
	}
	slices.SortFunc(settled, func(a, b candidate) int {
		return cmp.Or(a.at.Compare(b.at), strings.Compare(a.key, b.key))
	})
	for _, old := range settled[:len(settled)-maxSettledReceipts] {
		delete(receipts, old.key)
	}
}

package winlnk

import (
	"bytes"
	"encoding/binary"
	"testing"
	"unicode/utf16"
)

func TestShellLinkWithUnicodeTargetAndAllStringData(t *testing.T) {
	link := Spec{
		Target:       `C:\Users\田中 📦\qm-installer.exe`,
		Description:  "Update Tiger Quartermaster",
		RelativePath: `..\田中 📦\qm-installer.exe`,
		Arguments:    "update --pause",
		Show:         ShowNormal,
	}
	data, err := link.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	u32 := binary.LittleEndian.Uint32
	if got := u32(data); got != 76 {
		t.Fatalf("header size = %d", got)
	}
	clsid := []byte{1, 20, 2, 0, 0, 0, 0, 0, 192, 0, 0, 0, 0, 0, 0, 70}
	if got := data[4:20]; !bytes.Equal(got, clsid) {
		t.Fatalf("CLSID = %x", got)
	}
	if got := u32(data[20:]); got != 0xbe {
		t.Fatalf("LinkFlags = %#x", got)
	}
	if got := u32(data[60:]); got != 1 {
		t.Fatalf("ShowCommand = %d", got)
	}

	size := u32(data[76:])
	if size < 36 || int(size)+76 >= len(data) {
		t.Fatalf("LinkInfoSize = %d", size)
	}
	info := data[76 : 76+size]
	if header, flags, volume, network := u32(info[4:]), u32(info[8:]), u32(info[12:]), u32(info[20:]); header != 36 || flags != 1 || volume != 36 || network != 0 {
		t.Fatalf("LinkInfo header = %d, flags = %d, volume = %d, network = %d", header, flags, volume, network)
	}
	if volume, local := u32(info[36:]), u32(info[16:]); volume != 17 || local != 36+volume || u32(info[48:]) != 16 || info[52] != 0 {
		t.Fatalf("VolumeIDSize = %d, LocalBasePathOffset = %d", volume, local)
	}
	local, suffix := u32(info[16:]), u32(info[24:])
	if got, want := info[local:suffix], []byte("C:\\Users\\?? ?\\qm-installer.exe\x00"); !bytes.Equal(got, want) {
		t.Fatalf("LocalBasePath = %q", got)
	}
	localUnicode, suffixUnicode := u32(info[28:]), u32(info[32:])
	if suffix >= localUnicode || localUnicode >= suffixUnicode || suffixUnicode+2 != size {
		t.Fatalf("invalid Unicode offsets %d, %d for LinkInfoSize %d", localUnicode, suffixUnicode, size)
	}
	if info[suffix] != 0 || u32(info[8:]) != 1 || binary.LittleEndian.Uint16(info[suffixUnicode:]) != 0 {
		t.Fatal("expected empty CommonPathSuffix")
	}
	if got := utf16Text(info[localUnicode : suffixUnicode-2]); got != link.Target || binary.LittleEndian.Uint16(info[suffixUnicode-2:]) != 0 {
		t.Fatalf("LocalBasePathUnicode = %q", got)
	}

	fields := data[76+size:]
	for _, want := range []string{link.Description, link.RelativePath, `C:\Users\田中 📦`, link.Arguments} {
		count := binary.LittleEndian.Uint16(fields)
		end := 2 + 2*int(count)
		if got := utf16Text(fields[2:end]); got != want {
			t.Errorf("StringData = %q, want %q", got, want)
		}
		fields = fields[end:]
	}
	if !bytes.Equal(fields, []byte{0, 0, 0, 0}) {
		t.Fatalf("terminal block = %x", fields)
	}
}

func TestMinimizedShellLinkOnNetworkShare(t *testing.T) {
	data, err := (Spec{Target: `\\server\共有\apps\qm.exe`, Show: ShowMinNoActivate}).MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	u32 := binary.LittleEndian.Uint32
	if u32(data[20:]) != 0x92 || u32(data[60:]) != 7 {
		t.Fatalf("flags = %#x, show = %d", u32(data[20:]), u32(data[60:]))
	}
	info := data[76:]
	if u32(info[8:]) != 2 || u32(info[12:]) != 0 || u32(info[16:]) != 0 || u32(info[28:]) != 0 {
		t.Fatal("expected only the network path")
	}
	network := info[u32(info[20:]):u32(info[24:])]
	if u32(network) != uint32(len(network)) || u32(network[4:]) != 2 || u32(network[8:]) != 28 || u32(network[16:]) != 0x20000 {
		t.Fatalf("invalid CommonNetworkRelativeLink: %x", network)
	}
	if got := utf16Text(network[u32(network[20:]) : len(network)-2]); got != `\\server\共有` {
		t.Fatalf("NetNameUnicode = %q", got)
	}
	if got := utf16Text(info[u32(info[32:]) : u32(info)-2]); got != `\apps\qm.exe` {
		t.Fatalf("CommonPathSuffixUnicode = %q", got)
	}
}

func TestRejectsInvalidShellLink(t *testing.T) {
	for _, link := range []Spec{
		{Target: `C:relative.exe`, Show: ShowNormal},
		{Target: "C:\\a\x00b.exe", Show: ShowNormal},
		{Target: `C:\a.exe`, Show: 2},
		{Target: `C:\a.exe`, Arguments: "run\x00", Show: ShowNormal},
	} {
		if _, err := link.MarshalBinary(); err == nil {
			t.Errorf("encoded invalid link %+v", link)
		}
	}
}

func utf16Text(data []byte) string {
	words := make([]uint16, len(data)/2)
	for i := range words {
		words[i] = binary.LittleEndian.Uint16(data[2*i:])
	}
	return string(utf16.Decode(words))
}

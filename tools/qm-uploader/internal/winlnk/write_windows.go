//go:build windows

package winlnk

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

const (
	// IUnknown slots are shared by IShellLinkW and IPersistFile.
	queryInterface = 0
	release        = 2

	// IShellLinkW slots from ShObjIdl_core.h.
	setDescription      = 7
	setWorkingDirectory = 9
	setArguments        = 11
	setShowCmd          = 15
	setIconLocation     = 17
	setPath             = 20

	// IPersistFile slots from ObjIdl.h.
	save = 6
)

var (
	loadLibraryEx  = syscall.NewLazyDLL("kernel32.dll").NewProc("LoadLibraryExW")
	shellLinkClass = syscall.GUID{Data1: 0x00021401, Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
	shellLinkIID   = syscall.GUID{Data1: 0x000214f9, Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
	persistFileIID = syscall.GUID{Data1: 0x0000010b, Data4: [8]byte{0xc0, 0, 0, 0, 0, 0, 0, 0x46}}
)

type shellLink struct{ vtable *[21]uintptr }
type persistFile struct{ vtable *[9]uintptr }

// WriteFile creates the parent folder and saves a shortcut with the Windows Shell.
func WriteFile(path string, spec Spec) error {
	if !filepath.IsAbs(spec.Target) {
		return errors.New("shortcut target must be an absolute Windows path")
	}
	if spec.Show != ShowNormal && spec.Show != ShowMinNoActivate {
		return errors.New("invalid shortcut show command")
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	destination, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	dll, _ := syscall.UTF16PtrFromString("ole32.dll")
	const searchSystem32 = 0x00000800 // LOAD_LIBRARY_SEARCH_SYSTEM32
	module, _, err := loadLibraryEx.Call(uintptr(unsafe.Pointer(dll)), 0, searchSystem32)
	if module == 0 {
		return fmt.Errorf("load ole32.dll: %w", err)
	}
	ole32 := syscall.Handle(module)
	defer syscall.FreeLibrary(ole32)
	initialize, err := syscall.GetProcAddress(ole32, "CoInitializeEx")
	if err != nil {
		return err
	}
	uninitialize, err := syscall.GetProcAddress(ole32, "CoUninitialize")
	if err != nil {
		return err
	}
	create, err := syscall.GetProcAddress(ole32, "CoCreateInstance")
	if err != nil {
		return err
	}

	const (
		apartmentThreaded = 0x2        // COINIT_APARTMENTTHREADED
		changedMode       = 0x80010106 // RPC_E_CHANGED_MODE
		inprocServer      = 0x1        // CLSCTX_INPROC_SERVER
	)
	hr, _, _ := syscall.SyscallN(initialize, 0, apartmentThreaded)
	switch uint32(hr) {
	case 0, 1: // S_OK, S_FALSE
		defer syscall.SyscallN(uninitialize)
	case changedMode:
		// Use the apartment already initialized on this thread.
	default:
		return fmt.Errorf("CoInitializeEx failed with HRESULT 0x%08x", uint32(hr))
	}

	var link *shellLink
	hr, _, _ = syscall.SyscallN(create, uintptr(unsafe.Pointer(&shellLinkClass)), 0, inprocServer,
		uintptr(unsafe.Pointer(&shellLinkIID)), uintptr(unsafe.Pointer(&link)))
	if err := hresult("CoCreateInstance", hr); err != nil {
		return err
	}
	defer syscall.SyscallN(link.vtable[release], uintptr(unsafe.Pointer(link)))

	for _, setting := range []struct {
		slot  int
		name  string
		value string
	}{
		{setPath, "SetPath", spec.Target},
		{setArguments, "SetArguments", spec.Arguments},
		{setWorkingDirectory, "SetWorkingDirectory", filepath.Dir(spec.Target)},
		{setDescription, "SetDescription", spec.Description},
	} {
		value, err := syscall.UTF16PtrFromString(setting.value)
		if err != nil {
			return fmt.Errorf("%s: %w", setting.name, err)
		}
		hr, _, _ = syscall.SyscallN(link.vtable[setting.slot], uintptr(unsafe.Pointer(link)), uintptr(unsafe.Pointer(value)))
		if err := hresult(setting.name, hr); err != nil {
			return err
		}
	}
	hr, _, _ = syscall.SyscallN(link.vtable[setShowCmd], uintptr(unsafe.Pointer(link)), uintptr(spec.Show))
	if err := hresult("SetShowCmd", hr); err != nil {
		return err
	}
	icon, _ := syscall.UTF16PtrFromString(spec.Target)
	hr, _, _ = syscall.SyscallN(link.vtable[setIconLocation], uintptr(unsafe.Pointer(link)), uintptr(unsafe.Pointer(icon)), 0)
	if err := hresult("SetIconLocation", hr); err != nil {
		return err
	}

	var persist *persistFile
	hr, _, _ = syscall.SyscallN(link.vtable[queryInterface], uintptr(unsafe.Pointer(link)),
		uintptr(unsafe.Pointer(&persistFileIID)), uintptr(unsafe.Pointer(&persist)))
	if err := hresult("QueryInterface for IPersistFile", hr); err != nil {
		return err
	}
	defer syscall.SyscallN(persist.vtable[release], uintptr(unsafe.Pointer(persist)))

	hr, _, _ = syscall.SyscallN(persist.vtable[save], uintptr(unsafe.Pointer(persist)), uintptr(unsafe.Pointer(destination)), 1)
	return hresult("IPersistFile.Save", hr)
}

func hresult(operation string, result uintptr) error {
	if int32(result) < 0 {
		return fmt.Errorf("%s failed with HRESULT 0x%08x", operation, uint32(result))
	}
	return nil
}

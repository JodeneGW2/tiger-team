package app

import (
	"testing"
	"time"
)

func TestMemberAndOfficerHaveIndependentStopControls(t *testing.T) {
	if Control(lockAddr) == MemberControl {
		t.Fatal("member and officer controls must have different addresses")
	}

	// Keep both listeners open while the OS assigns the test ports.
	const local Control = "127.0.0.1:0"
	officer, ok := local.Acquire(0)
	if !ok {
		t.Fatal("could not start officer control")
	}
	defer officer.Release()
	member, ok := local.Acquire(0)
	if !ok {
		t.Fatal("could not start member control")
	}
	defer member.Release()

	Control(member.ln.Addr().String()).Stop()
	select {
	case <-member.Quit:
	case <-time.After(time.Second):
		t.Fatal("member control missed stop")
	}
	select {
	case <-officer.Quit:
		t.Fatal("member stop reached the officer")
	default:
	}
	Control(officer.ln.Addr().String()).Stop()
	select {
	case <-officer.Quit:
	case <-time.After(time.Second):
		t.Fatal("officer control missed stop")
	}
}

package codex

import (
	"context"
	"errors"
	"testing"
)

func TestNativeRevertGuardsHistoryAndVerifiesResult(t *testing.T) {
	options := fakeOptions(t)
	options.SessionID = testNativeID
	for _, tc := range []struct {
		mode, selected, latest, predecessor string
		retry                               bool
		want                                error
	}{
		{"paginated", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false, nil},
		{"stale", testFirstForkTurn, testFirstForkTurn, "", false, ErrNativeRevertStale},
		{"wrong-predecessor", testSecondForkTurn, testSecondForkTurn, "", false, ErrNativeRevertStale},
		{"active", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false, ErrNativeRevertStale},
		{"legacy", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false, ErrNativeRevertUnsupported},
		{"unknown-rpc", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false, ErrNativeRevertUnsupported},
		{"noop", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false, ErrNativeRevertUncertain},
		{"lost-response", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false, ErrNativeRevertUncertain},
		{"wrong-reply", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false, ErrNativeRevertUncertain},
		{"retry", testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, true, nil},
		{"retry-empty", testFirstForkTurn, testFirstForkTurn, "", true, nil},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Setenv("CODEX_ADAPTER_TEST_MODE", "revert-"+tc.mode)
			err := RevertNativeSession(context.Background(), options, tc.selected, tc.latest, tc.predecessor, tc.retry)
			if !errors.Is(err, tc.want) {
				t.Fatalf("revert error = %v, want %v", err, tc.want)
			}
		})
	}
	t.Run("wrong-resume", func(t *testing.T) {
		t.Setenv("CODEX_ADAPTER_TEST_MODE", "revert-wrong-resume")
		err := RevertNativeSession(context.Background(), options, testSecondForkTurn, testSecondForkTurn, testFirstForkTurn, false)
		if err == nil || errors.Is(err, ErrNativeRevertUncertain) {
			t.Fatalf("expected definitive failure for wrong resume ID, got %v", err)
		}
	})
}

func TestSupportsRevertVersion(t *testing.T) {
	for _, tc := range []struct {
		version string
		want    bool
	}{
		{"codex-cli 0.150.1", false},
		{"codex-cli 0.151.0-alpha.2", false},
		{"codex-cli 0.151.0\r\n", true},
		{"codex-cli 0.167.2", true},
		{"codex-cli 0.171.0-alpha.13.2", true},
		{"1.0.0", true},
		{"unknown", false},
	} {
		if got := supportsRevertVersion(tc.version); got != tc.want {
			t.Errorf("supportsRevertVersion(%q) = %v, want %v", tc.version, got, tc.want)
		}
	}
}

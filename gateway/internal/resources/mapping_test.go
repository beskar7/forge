package resources

import (
	"errors"
	"testing"

	"connectrpc.com/connect"
	apimeta "k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// Only "no such kind" may read as Unimplemented: clients treat it as "no
// objects of this kind exist" (for example, no users of a template).
func TestMappingErrorDistinguishesAbsenceFromOutage(t *testing.T) {
	gk := schema.GroupKind{Group: "controlplane.cluster.x-k8s.io", Kind: "KairosControlPlane"}
	absent := mappingError(gk, &apimeta.NoKindMatchError{GroupKind: gk})
	if connect.CodeOf(absent) != connect.CodeUnimplemented {
		t.Fatalf("absent kind: got %v", connect.CodeOf(absent))
	}
	outage := mappingError(gk, errors.New("unable to retrieve the complete list of server APIs"))
	if connect.CodeOf(outage) != connect.CodeUnavailable {
		t.Fatalf("discovery failure: got %v", connect.CodeOf(outage))
	}
}

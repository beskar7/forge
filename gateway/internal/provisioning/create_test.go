// Copyright 2026 The Beskar7 Authors.
// SPDX-License-Identifier: Apache-2.0

package provisioning

import (
	"context"
	"errors"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	clienttesting "k8s.io/client-go/testing"
)

var clusterGVR = schema.GroupVersionResource{Group: infraGroup, Version: apiVersion, Resource: "beskar7clusters"}

// lostAnswer stores each created object and then fails the request, as when
// the connection drops after the API server stored it.
func lostAnswer(existing ...runtime.Object) (*session, *dynamicfake.FakeDynamicClient) {
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{clusterGVR: "Beskar7ClusterList"}, existing...)
	dc.PrependReactor("create", "beskar7clusters", func(a clienttesting.Action) (bool, runtime.Object, error) {
		o := a.(clienttesting.CreateAction).GetObject().(*unstructured.Unstructured).DeepCopy()
		o.SetUID(types.UID("uid-" + o.GetName()))
		if err := dc.Tracker().Create(clusterGVR, o, o.GetNamespace()); err != nil {
			return true, nil, err
		}
		return true, nil, errors.New("connection reset by peer")
	})
	return &session{ns: "lab", run: "edge-0-abc", dc: dc, mapped: func(schema.GroupKind) (schema.GroupVersionResource, error) {
		return clusterGVR, nil
	}}, dc
}

func cluster(dry bool) map[string]any {
	return map[string]any{
		"apiVersion": infraGroup + "/" + apiVersion, "kind": "Beskar7Cluster",
		"metadata": meta("edge", "lab", nil),
	}
}

func TestCreateWhoseAnswerWasLostIsUndone(t *testing.T) {
	ss, dc := lostAnswer()
	st := ss.create(gkB7Cluster, cluster)
	uid, err := st.do(context.Background(), false)
	if err != nil || uid != "uid-edge" {
		t.Fatalf("uid %q, err %v: the stored object was not recognised", uid, err)
	}
	if err := st.undo(context.Background(), uid); err != nil {
		t.Fatal(err)
	}
	if _, err := dc.Resource(clusterGVR).Namespace("lab").Get(context.Background(), "edge", metaGet); !apierrors.IsNotFound(err) {
		t.Fatalf("object left behind: %v", err)
	}
}

func TestCreateLeavesAnotherRunsObjectAlone(t *testing.T) {
	// Somebody else's object of that name: the failure stands.
	other := &unstructured.Unstructured{Object: cluster(false)}
	other.SetAnnotations(map[string]string{RunAnnotation: "edge-0-zzz"})
	ss, _ := lostAnswer(other)
	ss.dc.(*dynamicfake.FakeDynamicClient).PrependReactor("create", "beskar7clusters",
		func(clienttesting.Action) (bool, runtime.Object, error) {
			return true, nil, errors.New("connection reset by peer")
		})
	if _, err := ss.create(gkB7Cluster, cluster).do(context.Background(), false); err == nil {
		t.Fatal("another run's object was taken for this run's")
	}
}

func TestCreateRefusedByTheServerIsNotLookedFor(t *testing.T) {
	// A refusal means nothing was stored by this request: an object of that
	// name is somebody else's, even with this run's value on it.
	other := &unstructured.Unstructured{Object: cluster(false)}
	other.SetAnnotations(map[string]string{RunAnnotation: "edge-0-abc"})
	ss, _ := lostAnswer(other)
	ss.dc.(*dynamicfake.FakeDynamicClient).PrependReactor("create", "beskar7clusters",
		func(clienttesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(clusterGVR.GroupResource(), "edge", errors.New("quota"))
		})
	if _, err := ss.create(gkB7Cluster, cluster).do(context.Background(), false); !apierrors.IsForbidden(err) {
		t.Fatalf("got %v: a refused create was taken for this run's", err)
	}
}

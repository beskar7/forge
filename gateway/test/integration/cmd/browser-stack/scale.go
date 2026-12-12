package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// The large inventory of the performance tests, spread over ten namespaces:
// 1,000 hosts, 100 pools, 100 clusters of ten machines, and an event for
// every host.
const (
	sites           = 10
	clustersPerSite = 10
	machinesEach    = 10
)

const (
	capiV = `"apiVersion":"cluster.x-k8s.io/v1beta2"`
	b7V   = `"apiVersion":"infrastructure.cluster.x-k8s.io/v1beta2"`
	image = `"targetImageURL":"https://images.example.test/node.raw.zst","inspectionImageURL":"http://boot.example.test/inspect.ipxe","targetImageDigest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`
)

// put creates an object given as JSON, with $ago() times, and returns its uid.
func (s *seeder) put(ctx context.Context, format string, args ...any) (string, error) {
	text, err := s.expand(ctx, fmt.Sprintf(format, args...))
	if err != nil {
		return "", err
	}
	u := &unstructured.Unstructured{}
	if err := json.Unmarshal([]byte(text), &u.Object); err != nil {
		return "", fmt.Errorf("%w in %s", err, text)
	}
	if err := s.create(ctx, u); err != nil {
		return "", fmt.Errorf("%s %s: %w", u.GetKind(), u.GetName(), err)
	}
	r, err := s.resource(u)
	if err != nil {
		return "", err
	}
	got, err := r.Get(ctx, u.GetName(), metav1.GetOptions{})
	if err != nil {
		return "", err
	}
	return string(got.GetUID()), nil
}

func owner(version, kind, name, uid string) string {
	return fmt.Sprintf(`[{%s,"kind":%q,"name":%q,"uid":%q,"controller":true}]`, version, kind, name, uid)
}

func (s *seeder) scale(ctx context.Context) error {
	start := time.Now()
	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(32)
	for site := range sites {
		ns := fmt.Sprintf("site-%02d", site)
		if _, err := s.put(ctx, `{"apiVersion":"v1","kind":"Namespace","metadata":{"name":%q}}`, ns); err != nil {
			return err
		}
		for c := range clustersPerSite {
			g.Go(func() error { return s.scaleCluster(ctx, ns, fmt.Sprintf("%s-c%02d", ns, c), c) })
		}
	}
	if err := g.Wait(); err != nil {
		return err
	}
	fmt.Printf("seeded the large inventory in %s\n", time.Since(start).Round(time.Second))
	return nil
}

// scaleCluster creates a cluster with its machines and their hosts, and a pool.
func (s *seeder) scaleCluster(ctx context.Context, ns, name string, n int) error {
	labels := fmt.Sprintf(`"cluster.x-k8s.io/cluster-name":%q`, name)
	workers := name + "-workers"
	machineSpec := func(machine, kind string) string {
		return fmt.Sprintf(`"clusterName":%q,"version":"v1.34.2","bootstrap":{"dataSecretName":%q},"infrastructureRef":{"apiGroup":"infrastructure.cluster.x-k8s.io","kind":%q,"name":%q}`, name, machine, kind, machine)
	}
	template := func(label, value string) string {
		return fmt.Sprintf(`"clusterName":%q,"replicas":%d,"selector":{"matchLabels":{%q:%q}},"template":{"metadata":{"labels":{%q:%q,%s}},"spec":{%s}}`,
			name, machinesEach-1, label, value, label, value, labels, machineSpec(workers, "Beskar7MachineTemplate"))
	}
	ready := `"replicas":9,"readyReplicas":9,"availableReplicas":9`

	if _, err := s.put(ctx, `{%s,"kind":"PhysicalHostPool","metadata":{"name":"pool-%s"},"spec":{"hostNamespaces":[%q],"namespaceSelector":{"matchLabels":{"forge.test/pool":%q}}},"status":{"members":10,"available":0,"claimed":10,"conditions":[{"type":"ClaimsValid","status":"True","reason":"ClaimsValid","message":"","lastTransitionTime":"$ago(5h)"}]}}`, b7V, name, ns, name); err != nil {
		return err
	}
	uid, err := s.put(ctx, `{%s,"kind":"Cluster","metadata":{"name":%q,"namespace":%q},"spec":{"controlPlaneEndpoint":{"host":"192.0.2.100","port":6443},"infrastructureRef":{"apiGroup":"infrastructure.cluster.x-k8s.io","kind":"Beskar7Cluster","name":%q}},"status":{"phase":"Provisioned","initialization":{"infrastructureProvisioned":true,"controlPlaneInitialized":true},"conditions":[{"type":"Available","status":"True","reason":"Available","message":"","lastTransitionTime":"$ago(30h)"}]}}`, capiV, name, ns, name)
	if err != nil {
		return err
	}
	if _, err := s.put(ctx, `{%s,"kind":"Beskar7Cluster","metadata":{"name":%q,"namespace":%q,"labels":{%s},"ownerReferences":%s},"spec":{"controlPlaneEndpoint":{"host":"192.0.2.100","port":6443}}}`,
		b7V, name, ns, labels, strings.ReplaceAll(owner(capiV, "Cluster", name, uid), `,"controller":true`, "")); err != nil {
		return err
	}
	if _, err := s.put(ctx, `{%s,"kind":"Beskar7MachineTemplate","metadata":{"name":%q,"namespace":%q},"spec":{"template":{"spec":{%s}}}}`, b7V, workers, ns, image); err != nil {
		return err
	}
	md, err := s.put(ctx, `{%s,"kind":"MachineDeployment","metadata":{"name":%q,"namespace":%q,"labels":{%s}},"spec":{%s},"status":{%s,"upToDateReplicas":9,"observedGeneration":1}}`,
		capiV, workers, ns, labels, template("cluster.x-k8s.io/deployment-name", workers), ready)
	if err != nil {
		return err
	}
	ms, err := s.put(ctx, `{%s,"kind":"MachineSet","metadata":{"name":%q,"namespace":%q,"labels":{%s,"cluster.x-k8s.io/deployment-name":%q},"ownerReferences":%s},"spec":{%s},"status":{%s}}`,
		capiV, workers+"-a", ns, labels, workers, owner(capiV, "MachineDeployment", workers, md), template("cluster.x-k8s.io/set-name", workers+"-a"), ready)
	if err != nil {
		return err
	}
	for i := range machinesEach {
		if err := s.scaleMachine(ctx, ns, name, labels, n*machinesEach+i, i, ms, machineSpec); err != nil {
			return err
		}
	}
	return nil
}

func (s *seeder) scaleMachine(ctx context.Context, ns, cluster, labels string, n, i int, set string, spec func(string, string) string) error {
	machine := fmt.Sprintf("%s-m%d", cluster, i)
	host := fmt.Sprintf("%s-h%03d", ns, n)
	owners := "[]"
	if i == 0 {
		labels += `,"cluster.x-k8s.io/control-plane":""`
	} else {
		owners = owner(capiV, "MachineSet", cluster+"-workers-a", set)
	}
	uid, err := s.put(ctx, `{%s,"kind":"Machine","metadata":{"name":%q,"namespace":%q,"labels":{%s},"ownerReferences":%s},"spec":{%s},"status":{"phase":"Running","nodeRef":{"name":%q}}}`,
		capiV, machine, ns, labels, owners, spec(machine, "Beskar7Machine"), host)
	if err != nil {
		return err
	}
	if _, err := s.put(ctx, `{%s,"kind":"Beskar7Machine","metadata":{"name":%q,"namespace":%q,"labels":{%s},"ownerReferences":%s},"spec":{%s,"providerID":"b7://%s/%s"},"status":{"phase":"Provisioned","ready":true,"conditions":[{"type":"Ready","status":"True","reason":"Ready","message":"","lastTransitionTime":"$ago(20m)"}]}}`,
		b7V, machine, ns, labels, owner(capiV, "Machine", machine, uid), image, ns, host); err != nil {
		return err
	}

	// A two-socket server with 16 DIMMs, 8 disks and 4 ports.
	parts := func(n int, format string) string {
		all := make([]string, n)
		for i := range all {
			all[i] = strings.ReplaceAll(format, "#", fmt.Sprint(i))
		}
		return strings.Join(all, ",")
	}
	uid, err = s.put(ctx, `{%s,"kind":"PhysicalHost","metadata":{"name":%q,"namespace":%q,"labels":{"rack":"r%d"}},"spec":{"redfishConnection":{"address":"https://%s.bmc.example.test","credentialsSecretRef":"%s-bmc"},"consumerRef":{%s,"kind":"Beskar7Machine","namespace":%q,"name":%q}},"status":{"state":"Ready","ready":true,"observedPowerState":"On","conditions":[{"type":"RedfishConnectionReady","status":"True","reason":"Connected","message":"","lastTransitionTime":"$ago(72h)"}],"inspectionPhase":"Complete","inspectionTimestamp":"$ago(48h)","inspectionReport":{"timestamp":"$ago(48h)","contractVersion":"v4.6","manufacturer":"Example","model":"X1 Dual Socket","serialNumber":"SN-%s","bootModeDetected":"UEFI","bootMACAddress":"02:00:00:00:00:01","targetDisk":"/dev/nvme0n1","cpus":[%s],"memory":[%s],"disks":[%s],"nics":[%s]}}}`,
		b7V, host, ns, n%20, host, host, b7V, ns, machine, host,
		parts(2, `{"id":"CPU#","vendor":"Example","model":"Server 32C","cores":32,"threads":64,"frequency":"2600MHz"}`),
		parts(16, `{"id":"DIMM#","type":"DDR5","capacity":"64GB","speed":"4800MT/s"}`),
		parts(8, `{"name":"nvme#n1","model":"Example NVMe","serialNumber":"D-#","sizeGB":1920,"type":"NVMe"}`),
		parts(4, `{"name":"eno#","macAddress":"02:00:00:00:00:0#","driver":"ice","speed":"25Gbps","ipAddresses":["192.0.2.1#"]}`))
	if err != nil {
		return err
	}
	_, err = s.put(ctx, `{"apiVersion":"v1","kind":"Event","metadata":{"name":"%s.1","namespace":%q},"involvedObject":{%s,"kind":"PhysicalHost","namespace":%q,"name":%q,"uid":%q},"type":"Warning","reason":"BMCUnreachable","message":"connect to the BMC timed out after 30s","count":3,"firstTimestamp":"$ago(2h)","lastTimestamp":"$ago(4m)","source":{"component":"beskar7"}}`,
		host, ns, b7V, ns, host, uid)
	return err
}

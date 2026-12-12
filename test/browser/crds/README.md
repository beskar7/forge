# Cluster API CRDs (test fixtures)

MachineDeployment and MachineSet from Cluster API v1.13.6 `config/crd/bases`
(Apache-2.0), reduced to the v1beta2 version with conversion set to `None`,
because envtest runs no conversion webhook. The other CRDs come from
`gateway/test/integration/testdata/crds`.

import {
  type ProvisionForm,
  emptyProvisionForm,
} from '../app/features/clusters/provision/provision';

export const TEST_SSH_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb8ZJfT2RbnM0yBH5yQ0bJcVZbW3Ml6j0Fv8cZq9qXy me@x';

/** A provisioning form with the example's values filled in. */
export function validProvisionForm(): ProvisionForm {
  return {
    ...emptyProvisionForm('lab'),
    host: 'node-1',
    clusterName: 'edge',
    machineName: 'edge-cp-0',
    nodeIp: '192.168.10.21',
    inspectionImageUrl: 'https://boot.example.invalid/inspector',
    targetImageUrl: 'http://images.example.invalid/k.raw',
    digest: 'sha256:' + 'a'.repeat(64),
    kubernetesVersion: 'v1.31.0',
    sshKeys: TEST_SSH_KEY + '\n\n',
  };
}

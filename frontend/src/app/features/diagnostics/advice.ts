/**
 * What a Beskar7 condition reason means for an operator, from the v0.14 API
 * documentation and troubleshooting guide. Reasons that are not listed are
 * shown with Beskar7's own message only; Forge does not guess.
 */
export const ADVICE: Readonly<Record<string, string>> = {
  // PhysicalHost: BMC connection
  BMCUnreachable:
    'The BMC does not answer on the network. Beskar7 retries by itself, so nothing needs to be deleted. If it lasts, check the BMC address and the path from the controller to it.',
  CredentialsNotAuthorized:
    'The credentials Secret does not allow its use for this address, so the BMC was not contacted. First check that the address really is this host’s BMC: someone may have changed it. If it is, correct the bmc-addresses annotations on the Secret.',
  MissingCredentials:
    'The credentials Secret is missing or lacks a username or password. Create it or correct the reference.',
  RedfishConnectionFailed:
    'The BMC answered but refused the connection. Check the username and password, the BMC’s certificate, and that Redfish is enabled on the BMC.',
  RedfishQueryFailed:
    'The BMC accepted the connection but a Redfish request failed. Check the BMC user’s permissions and the BMC’s own health.',
  InsecureCABundleConflict:
    'insecureSkipVerify and caBundleSecretRef are both set. Remove one of them.',
  CABundleFetchFailed:
    'The CA bundle Secret is missing, or has no usable ca.crt or tls.crt key in the host’s namespace.',
  PowerOnFailed:
    'The BMC refused to power the host on. Check the BMC user’s permissions, its license and hardware interlocks.',
  PowerOffFailed:
    'The BMC refused to power the host off. Check the BMC user’s permissions and its license.',
  SetBootPXEFailed:
    'The BMC refused the network boot override. Check that the host supports PXE boot and the BMC user may change boot settings.',
  // PhysicalHost: network data
  NetworkDataSecretNotFound: 'The network data Secret the host names does not exist.',
  NetworkDataNotAuthorized:
    'The network data Secret’s network-data-host annotation does not name this host.',
  NetworkDataInvalid: 'The network data Secret has no networkData value, or it is too large.',
  NetworkDataStale: 'The network data Secret was written for another machine than the current one.',
  // PhysicalHost: cleaning
  CleaningFailed:
    'The wipe failed, and Beskar7 holds the host so it is not reused with its old data. Set a new value in spec.cleaning.request to try again. Setting the cleaning mode to Disabled releases the host unwiped.',
  CleaningTimedOut:
    'The cleaning run did not report in time, and Beskar7 holds the host so it is not reused with its old data. Check that it can boot the inspector, then set a new value in spec.cleaning.request. Setting the cleaning mode to Disabled releases the host unwiped.',
  CleaningNotConfigured:
    'The host waits to be cleaned, but the Beskar7 manager has no cleaning image URL. Set it in the manager’s configuration.',
  // Beskar7Machine: waiting for a host
  WaitingForPhysicalHost:
    'No host is available. Register or release one; the machine carries on by itself.',
  NoMatchingPhysicalHost:
    'Hosts exist, but none that is available matches the machine’s host selector or failure domain. Check the labels on the hosts.',
  PoolNotAvailable:
    'The pool the machine names does not exist, does not admit the machine’s namespace, or pools are turned off in the manager. Beskar7 does not say which.',
  PhysicalHostAssociationFailed: 'Claiming a host failed. Beskar7 tries again by itself.',
  PoolGrantRevoked:
    'The claim is no longer covered by the pool. The node keeps running and nothing is released, but Beskar7 refuses the host’s callbacks. Restore the pool’s grant or membership, or replace the machine.',
  // Beskar7Machine: waiting during provisioning
  WaitingForBMC:
    'The claimed host’s BMC cannot be used now; the host’s own page says why. The machine carries on by itself, so do not delete it for this.',
  WaitingForNetworkData:
    'The claimed host’s network data Secret cannot be used yet. The host has not been booted; correct the Secret and the machine carries on.',
  WaitingForTargetImageDigest:
    'The checksum file at targetImageDigestURL could not be used. No host is held for it. Correct the file or the URL; Beskar7 tries again within five minutes.',
  WaitingForBootstrapData:
    'The bootstrap provider has not written the bootstrap data yet. Check the bootstrap config and the control plane of the cluster.',
  BootstrapCredentialsConflict:
    'A Secret that does not belong to the host uses the name <host>-bootstrap-token. Check what it is for, then delete it.',
  NodeProviderIDMismatch:
    'The node registered with another provider ID, which cannot be changed. Cluster API cannot link it to the machine until the node is recreated with the right one.',
  // Beskar7Machine: terminal
  BootstrapDataUnavailable:
    'The bootstrap data Secret was not found. This failure is final: delete the Cluster API Machine so that its owner replaces it.',
  PhysicalHostError:
    'The claimed host is in an error that needs a change, such as wrong credentials or a rejected certificate. Correct the host, then delete the Cluster API Machine so that its owner replaces it.',
  InvalidHostSelector:
    'The host selector cannot be evaluated. This failure is final: correct the machine template and roll out the machines.',
  HardwareRequirementsNotMet:
    'The host has less CPU, memory or disk than the machine asks for. This failure is final: lower the requirements or select other hosts, then replace the machine.',
  InspectionTimedOut:
    'The inspector did not report in time. Usually the host did not boot it over the network, or could not reach the Beskar7 callback URL. Check the host’s console, PXE setup and the callback URL, then replace the machine.',
  DeploymentFailed:
    'The inspector reported that writing the image failed: the download, the digest check or the disk. Correct the cause, then replace the machine.',
  DeploymentTimedOut:
    'The image was not written in time. Check that the host can reach the image server, or raise the manager’s deployment timeout for slow storage, then replace the machine.',
};

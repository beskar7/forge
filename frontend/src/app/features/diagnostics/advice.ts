/** Nothing recreates a Machine that no controller owns. */
const REPLACE =
  'delete the Cluster API Machine. A control plane or MachineSet then replaces it; a Machine that was created on its own must be created again.';

/** A MachineSet replaces from its own template, also when the deployment has a newer one. */
const FROM_TEMPLATE =
  'If the cause is in the machine template, such as a wrong URL or digest, a replacement fails the same way: clone the template, correct the clone and point the MachineDeployment or control plane at it. That replaces every machine made from the old template, healthy ones included. A control plane can hold the rollout until its failed Machine is deleted, so delete that one then. If the new machine then finds no free host, scale a MachineDeployment whose machines are not needed to 0 and back up.';

/** Changing the template reference rolls out every machine, healthy ones too. */
const ROLLOUT =
  'clone the machine template, correct the clone and point the MachineDeployment or control plane at it. That replaces every machine made from the old template and wipes their hosts, healthy ones included. A control plane can hold the rollout until its failed Machine is deleted, so delete that one then.';

/**
 * What a Beskar7 condition reason means for an operator, from the v0.17 API
 * documentation and troubleshooting guide. Reasons that are not listed are
 * shown with Beskar7's own message only; Forge does not guess.
 */
export const ADVICE: Readonly<Record<string, string>> = {
  // PhysicalHost: BMC connection
  BMCUnreachable:
    'The BMC does not answer on the network. Beskar7 retries by itself, so nothing needs to be deleted. If it lasts, check the BMC address and the path from the controller to it.',
  CredentialsNotAuthorized:
    'The credentials Secret does not allow its use for this host, so the BMC was not contacted. First check that the address really is this host’s BMC: someone may have changed it. If it is, correct the annotation that the message names.',
  MissingCredentials:
    'The credentials Secret is missing or lacks a username or password. Create it or correct the reference.',
  RedfishConnectionFailed:
    'Beskar7 could not open a Redfish connection to the BMC. If the message says that the certificate could not be verified, Beskar7 refused it and sent no credentials: check that the address is this host’s BMC, then use the CA that signed its certificate (the credentials Secret’s bmc-ca-secret annotation must name the CA’s Secret too), or give the BMC a valid certificate for this address. If the message names the CA bundle, its Secret holds no valid PEM certificate. Otherwise check the scheme and port of the address, and that Redfish is enabled on the BMC.',
  RedfishQueryFailed:
    'The BMC answered but a Redfish request failed. If the message contains 401, the BMC did not accept the username or password: replace them with Rotate credentials on the host page. Otherwise check the BMC user’s permissions and the BMC’s own health.',
  InsecureCABundleConflict:
    'insecureSkipVerify and caBundleSecretRef are both set. Remove one of them.',
  CABundleFetchFailed:
    'The CA bundle Secret is missing, or has no usable ca.crt or tls.crt key in the host’s namespace.',
  // PhysicalHost: network data
  NetworkDataSecretNotFound: 'The network data Secret the host names does not exist.',
  NetworkDataNotAuthorized:
    'The network data Secret’s network-data-host annotation does not name this host.',
  NetworkDataInvalid: 'The network data Secret has no networkData value, or it is too large.',
  NetworkDataStale: 'The network data Secret was written for another machine than the current one.',
  // PhysicalHost: cleaning
  CleaningFailed:
    'The wipe failed, and Beskar7 holds the host so it is not reused with its old data. Retry cleaning on the host’s page. Skip cleaning there releases the host unwiped.',
  CleaningTimedOut:
    'The cleaning run did not report in time, or the BMC kept refusing to boot it, and Beskar7 holds the host so it is not reused with its old data. Check that it can boot the inspector, and whether the manager’s log says “kernel command line too long; use a smaller callback CA” (from v0.17, mostly because of a large callback CA), then retry cleaning on the host’s page. Skip cleaning there releases the host unwiped.',
  CleaningPending:
    'The cleaning run has not been booted. If the message names a Secret, check what that Secret is for, then delete it. Otherwise the manager’s log has the cause: check that the BMC user may change the boot device and the power state.',
  CleaningNotConfigured:
    'The host waits to be cleaned, but the Beskar7 manager has no cleaning image URL. Set it in the manager’s configuration.',
  // PhysicalHost: onboarding (inspection before a claim)
  OnboardingTimedOut:
    'The inspection before a claim brought no report. The host can still be claimed, but without a report not by a machine that checks the hardware at claim time (matchAt: Claim), and by no machine at all while its policy is OnRegistration. Check that the BMC user may boot it, that it boots the inspector over the network and reaches the Beskar7 callback URL, and that the inspector implements contract v4.5 or later. If the manager’s log says “kernel command line too long; use a smaller callback CA” (from v0.17), use a smaller callback CA. Beskar7 does not try again by itself: a new value in spec.inspection.request starts another run.',
  OnboardingFailed:
    'Beskar7 could not run the inspection before a claim. The host can still be claimed, but without a report not by a machine that checks the hardware at claim time (matchAt: Claim), and by no machine at all while its policy is OnRegistration. Correct what the message names; a new value in spec.inspection.request then starts another run.',
  // PhysicalHost and Beskar7Machine: a boot that waits (v0.17)
  WaitingForBootHook:
    'Something outside Beskar7 holds back the boot of this server with a pre-boot.hook annotation on the host, whose key names it. Find out what it waits for: it removes the annotation when the server may boot, and Beskar7 then goes on by itself. If it no longer exists, remove the annotation by hand.',
  // PhysicalHost: first boot of the installed system (v0.17)
  WaitingForPowerOff:
    'The image is written, and Beskar7 waits for the server to be off before it boots the installed system. It forces the server off five minutes after the report, which needs the BMC. Check that the BMC answers and that its user may change the power state.',
  ClearingBootOverride:
    'The image is written and the server was seen off. Before Beskar7 boots the installed system, it clears the network boot it had set, and the BMC did not answer that or refused the credentials. Beskar7 tries again by itself. If it lasts, check that the BMC answers and that its credentials are right.',
  BootingInstalledOS:
    'Beskar7 told the BMC to turn the server on into its installed system, and has not seen it on yet. Check that the BMC answers and whether the server is on.',
  // Beskar7Machine: waiting for a host
  WaitingForPhysicalHost:
    'No host can be claimed now. If the message says that available hosts were skipped, correct what it names. Otherwise register a host or free one; the machine then carries on by itself.',
  NoMatchingPhysicalHost:
    'No host that is available meets what the machine asks for, which the message lists. Compare it with the labels and the inspected hardware of the hosts.',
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
  PhysicalHostNotReady:
    'The claimed host has not finished for longer than a run normally takes. If it is Deploying, look at its InstalledOSBooted condition. If it is still InUse, the inspector was never booted: the manager’s log has the cause. Check that the BMC user may change the boot device and the power state.',
  WaitingForHostAdoption:
    'The machine held this host before, and waits for the host to report Ready again. This is normal for a short time after a cluster was moved. If it lasts, check what the host reports.',
  BootstrapCredentialsConflict:
    'A Secret that does not belong to the host uses the name <host>-bootstrap-token. Check what it is for, then delete it.',
  NodeProviderIDMismatch:
    'The node registered with another provider ID, which cannot be changed. Cluster API cannot link it to the machine until the node is recreated with the right one.',
  // Beskar7Machine: terminal
  BootstrapDataUnavailable: `The bootstrap data Secret was not found. This failure is final: ${REPLACE}`,
  BootstrapFormatUnsupported: `A machine with targetImageLayout Generic needs bootstrap data in cloud-config format, and this Secret names another one. This failure is final. Correct the format where the machine’s bootstrap config comes from, its template or control plane, then ${REPLACE}`,
  InspectorContractUnsupported: `A machine with targetImageLayout Generic needs an inspector at contract v5 (v0.8.0) or later. Nothing was written to the host’s disk. This failure is final. If inspectionImageURL names the version, ${ROLLOUT} If it is a fixed address, put the new inspector there, then ${REPLACE}`,
  InvalidMachineHostname:
    'A machine with targetImageLayout Generic uses its Machine’s name as host name, so that name must have at most 63 characters and no dots. No host was claimed. This failure is final, and a replacement whose name is as long or has dots fails too: use short names without dots for the cluster and the MachineDeployment or control plane.',
  PhysicalHostError: `The claimed host is in an error that needs a change, such as wrong credentials or a rejected certificate. Correct the host, then ${REPLACE}`,
  InvalidHostSelector: `The host selector cannot be evaluated. This failure is final, and a replacement from the same template fails too. To correct it, ${ROLLOUT}`,
  HardwareRequirementsNotMet: `The host has less CPU, memory or disk than the machine asks for, or lacks its PCI devices. If the report lists no PCI devices, the inspector may be older than v0.9.0, which reports them. This failure is final. To keep the requirements, first make sure this host is not chosen again, for example by changing the labels the host selector matches, then ${REPLACE} To change the requirements instead, ${ROLLOUT}`,
  InspectionTimedOut: `The inspector did not report in time. Usually the host did not boot it over the network, or could not reach the Beskar7 callback URL. Check the host’s console, PXE setup and the callback URL. From v0.17, Beskar7 also refuses to boot a host whose kernel command line gets too long, mostly because of a large callback CA, long URLs or a long disk link: the manager’s log then says “kernel command line too long; use a smaller callback CA”. Correct the cause, then ${REPLACE}`,
  DeploymentFailed: `The inspector reported that writing the image failed: the download, the digest check or the disk. ${FROM_TEMPLATE} Otherwise correct the cause, then ${REPLACE}`,
  DeploymentTimedOut: `The image was not written in time. Check that the host can reach the image server, or raise the manager’s deployment timeout for slow storage, then ${REPLACE}`,
};

/** Names of PCI classes (2 digits) and of common subclasses (4), from the PCI Code and ID Assignment Specification. */
const CLASSES: Record<string, string> = {
  '00': 'Unclassified',
  '01': 'Storage controller',
  '0100': 'SCSI controller',
  '0104': 'RAID controller',
  '0106': 'SATA controller',
  '0107': 'SAS controller',
  '0108': 'NVMe controller',
  '02': 'Network controller',
  '0200': 'Ethernet controller',
  '0207': 'InfiniBand controller',
  '03': 'Display controller',
  '0300': 'VGA controller',
  '0302': '3D controller',
  '04': 'Multimedia controller',
  '0403': 'Audio device',
  '05': 'Memory controller',
  '06': 'Bridge',
  '0600': 'Host bridge',
  '0601': 'ISA bridge',
  '0604': 'PCI bridge',
  '07': 'Communication controller',
  '08': 'System peripheral',
  '09': 'Input device',
  '0a': 'Docking station',
  '0b': 'Processor',
  '0c': 'Serial bus controller',
  '0c03': 'USB controller',
  '0d': 'Wireless controller',
  '0e': 'Intelligent controller',
  '0f': 'Satellite controller',
  '10': 'Encryption controller',
  '11': 'Signal processing controller',
  '12': 'Processing accelerator',
  '13': 'Non-essential instrumentation',
  '40': 'Coprocessor',
  ff: 'Unassigned class',
};

/** What a class code says a device is, or '' for a class without a name here. */
export function pciClassName(code: string | undefined): string {
  const c = (code ?? '').toLowerCase();
  return CLASSES[c.slice(0, 4)] ?? CLASSES[c.slice(0, 2)] ?? '';
}

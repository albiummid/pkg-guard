// The Flutter framework pack, on the Pub ecosystem: the packages the Flutter SDK provides are left out of the scan. The SDK
// constraints of an Update are checked by the Pub adapter's Compatibility check.
import type { FrameworkPack } from './pack';

export const flutterPack: FrameworkPack = {
  id: 'flutter',
  name: 'Flutter',
  ecosystem: 'Pub',
  package: 'flutter',
  skips: (e) => e.range.startsWith('sdk:'),
  notes: ["Pub's advisory coverage is limited: no vulnerability found does not mean a package has none."],
};

/**
 * A Suppression hides one Advisory, or the update suggestions of one package, without changing the dependency. Host settings hold
 * them; a shared policy file (#62) will hold the same shape. `id` is an Advisory id (any alias of it matches) for `advisory`, and
 * the package name for `package`.
 */
export interface Suppression {
  kind: 'advisory' | 'package';
  id: string;
  /** Why it was suppressed. Shown in the Suppressions section; does not change what is hidden. */
  reason?: string;
  /**
   * ISO 8601 instant or date after which the Suppression no longer applies and its Finding returns. Absent means no expiry.
   * A value that is not a date counts as expired, so the Finding stays visible.
   * A date alone lapses at UTC midnight at the start of that day.
   */
  expires?: string;
}

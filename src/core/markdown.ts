// Markdown helpers shared by the upgrade report and the sections an Ecosystem adapter adds to it.

/** Text made safe for one cell of a Markdown table: pipes escaped, line breaks flattened. */
export const tableCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

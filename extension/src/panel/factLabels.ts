/**
 * The label the Profile editor shows for each Known key. A Fact pick's Basis
 * line names an entry by the same label (spec #146), so both read it here.
 */
export const FACT_LABELS: Record<string, string> = {
  firstName: 'First name', lastName: 'Last name', fullName: 'Full name',
  preferredName: 'Preferred name', email: 'Email', phone: 'Phone',
  location: 'Current location', city: 'City', region: 'State or region', country: 'Country',
  linkedin: 'LinkedIn URL', github: 'GitHub URL', portfolio: 'Portfolio URL',
  currentCompany: 'Current company', currentTitle: 'Current title', workAuth: 'Work authorization',
  relocate: 'Willing to relocate', salary: 'Salary expectation', notice: 'Notice period',
  earliestStart: 'Earliest start date', remotePreference: 'Remote preference', pronouns: 'Pronouns',
}

/** A Known key's label, or the key itself when it has none. */
export const factLabel = (key: string): string => FACT_LABELS[key] ?? key

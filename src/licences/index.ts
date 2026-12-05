import notices from './notices.json'

export interface LicenceEntry {
  key: string
  title: string
  version: string
  license: string
  text: string
}

interface NoticesFile {
  packages: { name: string; version: string; license: string; text: number }[]
  texts: string[]
}

export const HERMES_PACKAGE = '@hermes/shared'

/** Hermes (Nous MIT) first, then alphabetical. */
export function toEntries(file: NoticesFile): LicenceEntry[] {
  const entries = file.packages.map((pkg) => ({
    key: `${pkg.name}@${pkg.version}`,
    title: pkg.name === HERMES_PACKAGE ? 'Hermes Agent (@hermes/shared)' : pkg.name,
    version: pkg.version,
    license: pkg.license,
    text: file.texts[pkg.text] ?? ''
  }))
  return entries.sort((a, b) => {
    const ah = a.key.startsWith(`${HERMES_PACKAGE}@`) ? 0 : 1
    const bh = b.key.startsWith(`${HERMES_PACKAGE}@`) ? 0 : 1
    return ah - bh || a.key.localeCompare(b.key)
  })
}

export const licenceEntries: LicenceEntry[] = toEntries(notices as NoticesFile)

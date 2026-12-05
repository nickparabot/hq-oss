/**
 * Media adapter (G4: platform code behind an adapter). Android: modules/hq-media (PdfRenderer,
 * FileProvider share, MediaStore save). iOS and tests: absent, so every call rejects and the app
 * shows file cards with no preview, Share or Save.
 */
import { requireOptionalNativeModule } from 'expo'

interface Native {
  sdkInt: number
  renderPdfPage(fileUri: string, page: number, width: number, outUri: string): Promise<{ pageCount: number; width: number; height: number }>
  share(fileUri: string, mime: string, title: string): Promise<void>
  saveToCollection(fileUri: string, name: string, mime: string, collection: SaveCollection): Promise<string>
}

export type SaveCollection = 'pictures' | 'movies' | 'music' | 'downloads'

const native = requireOptionalNativeModule<Native>('HqMedia')

export class MediaUnavailableError extends Error {
  constructor() {
    super('Not available on this phone')
    this.name = 'MediaUnavailableError'
  }
}

function need(): Native {
  if (!native) throw new MediaUnavailableError()
  return native
}

export const mediaNative = {
  available: (): boolean => native !== null,
  /** 0 when unknown (iOS, tests). */
  sdkInt: (): number => native?.sdkInt ?? 0,
  renderPdfPage: (fileUri: string, page: number, width: number, outUri: string) => need().renderPdfPage(fileUri, page, width, outUri),
  share: (fileUri: string, mime: string, title: string) => need().share(fileUri, mime, title),
  saveToCollection: (fileUri: string, name: string, mime: string, collection: SaveCollection) => need().saveToCollection(fileUri, name, mime, collection)
}

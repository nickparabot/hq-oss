/**
 * Icons (README §5.5): Lucide line icons at a 1.75 stroke, sized and coloured from the theme. No
 * emoji or Unicode glyphs as icons anywhere (they render differently on every Android OEM).
 *
 * Icons are imported one file each (`lucide-react-native/icons/<name>`) so the bundle carries only
 * the icons HQ uses, not the whole set. Add new ones to `icons` below.
 *
 * An Icon is decorative: it is hidden from accessibility, and the control around it carries the
 * label (every icon-only control keeps its existing accessibilityLabel).
 */
import type { LucideIcon } from 'lucide-react-native'
import Activity from 'lucide-react-native/icons/activity'
import Archive from 'lucide-react-native/icons/archive'
import Folder from 'lucide-react-native/icons/folder'
import FolderInput from 'lucide-react-native/icons/folder-input'
import LayoutGrid from 'lucide-react-native/icons/layout-grid'
import Pencil from 'lucide-react-native/icons/pencil'
import Bell from 'lucide-react-native/icons/bell'
import Check from 'lucide-react-native/icons/check'
import Copy from 'lucide-react-native/icons/copy'
import ChevronDown from 'lucide-react-native/icons/chevron-down'
import ChevronLeft from 'lucide-react-native/icons/chevron-left'
import ChevronRight from 'lucide-react-native/icons/chevron-right'
import ChevronUp from 'lucide-react-native/icons/chevron-up'
import Circle from 'lucide-react-native/icons/circle'
import CircleDot from 'lucide-react-native/icons/circle-dot'
import Ellipsis from 'lucide-react-native/icons/ellipsis'
import FileText from 'lucide-react-native/icons/file-text'
import House from 'lucide-react-native/icons/house'
import Image from 'lucide-react-native/icons/image'
import Info from 'lucide-react-native/icons/info'
import Inbox from 'lucide-react-native/icons/inbox'
import Kanban from 'lucide-react-native/icons/kanban'
import Lock from 'lucide-react-native/icons/lock'
import Menu from 'lucide-react-native/icons/menu'
import MessageCircle from 'lucide-react-native/icons/message-circle'
import Mic from 'lucide-react-native/icons/mic'
import Newspaper from 'lucide-react-native/icons/newspaper'
import Paperclip from 'lucide-react-native/icons/paperclip'
import Plus from 'lucide-react-native/icons/plus'
import Search from 'lucide-react-native/icons/search'
import Settings from 'lucide-react-native/icons/settings'
import Smartphone from 'lucide-react-native/icons/smartphone'
import Square from 'lucide-react-native/icons/square'
import SquarePen from 'lucide-react-native/icons/square-pen'
import SquareCheck from 'lucide-react-native/icons/square-check'
import SlidersHorizontal from 'lucide-react-native/icons/sliders-horizontal'
import SquareKanban from 'lucide-react-native/icons/square-kanban'
import Star from 'lucide-react-native/icons/star'
import Volume2 from 'lucide-react-native/icons/volume-2'
import X from 'lucide-react-native/icons/x'
import ExternalLink from 'lucide-react-native/icons/external-link'
import FingerprintPattern from 'lucide-react-native/icons/fingerprint-pattern'
import CircleAlert from 'lucide-react-native/icons/circle-alert'
import Download from 'lucide-react-native/icons/download'
import File from 'lucide-react-native/icons/file'
import FileQuestionMark from 'lucide-react-native/icons/file-question-mark'
import FileX from 'lucide-react-native/icons/file-x'
import Film from 'lucide-react-native/icons/film'
import ArrowUp from 'lucide-react-native/icons/arrow-up'
import ListPlus from 'lucide-react-native/icons/list-plus'
import MessageSquareText from 'lucide-react-native/icons/message-square-text'
import Share2 from 'lucide-react-native/icons/share-2'
import Headphones from 'lucide-react-native/icons/headphones'
import Pause from 'lucide-react-native/icons/pause'
import Play from 'lucide-react-native/icons/play'
import RotateCw from 'lucide-react-native/icons/rotate-cw'
import Camera from 'lucide-react-native/icons/camera'
import Keyboard from 'lucide-react-native/icons/keyboard'
import QrCode from 'lucide-react-native/icons/qr-code'
import ScanQrCode from 'lucide-react-native/icons/scan-qr-code'
import ShieldCheck from 'lucide-react-native/icons/shield-check'
import SquareTerminal from 'lucide-react-native/icons/square-terminal'
import TriangleAlert from 'lucide-react-native/icons/triangle-alert'
import WifiOff from 'lucide-react-native/icons/wifi-off'
import Workflow from 'lucide-react-native/icons/workflow'

import { ICON_STROKE, iconSize, useTheme, type Colors } from './theme'

export const icons = {
  activity: Activity,
  bell: Bell,
  back: ChevronLeft,
  check: Check,
  chevronDown: ChevronDown,
  chevronRight: ChevronRight,
  chevronUp: ChevronUp,
  circle: Circle,
  circleDot: CircleDot,
  close: X,
  more: Ellipsis,
  file: FileText,
  home: House,
  image: Image,
  info: Info,
  inbox: Inbox,
  kanban: Kanban,
  lock: Lock,
  menu: Menu,
  messageCircle: MessageCircle,
  mic: Mic,
  newChat: SquarePen,
  newspaper: Newspaper,
  paperclip: Paperclip,
  plus: Plus,
  search: Search,
  settings: Settings,
  smartphone: Smartphone,
  square: Square,
  squareCheck: SquareCheck,
  // The Board tab: plain `kanban` reads as stray bars at nav size (D2.1); the frame anchors it.
  squareKanban: SquareKanban,
  star: Star,
  // D8: the Automations group row (no single agent owns it).
  workflow: Workflow,
  stop: Square,
  volume: Volume2,
  // D3 media (AC-M15: every state has its own icon).
  alert: TriangleAlert,
  audio: Headphones,
  download: Download,
  fileGeneric: File,
  fileGone: FileX,
  fileUnknown: FileQuestionMark,
  limit: CircleAlert,
  offline: WifiOff,
  pause: Pause,
  play: Play,
  retry: RotateCw,
  video: Film,
  // D3c viewer and composer.
  goToMessage: MessageSquareText,
  queue: ListPlus,
  send: ArrowUp,
  share: Share2,
  // D4 decision screens.
  externalLink: ExternalLink,
  fingerprint: FingerprintPattern,
  // D5 board filters.
  sliders: SlidersHorizontal,
  // D6a welcome and pairing.
  camera: Camera,
  keyboard: Keyboard,
  qrCode: QrCode,
  scanQr: ScanQrCode,
  shieldCheck: ShieldCheck,
  terminal: SquareTerminal,
  // D7c select-text reader.
  copy: Copy,
  // D9 projects: the strip's "All projects" chip, Move to project, the project menu.
  grid: LayoutGrid,
  folder: Folder,
  moveTo: FolderInput,
  archive: Archive,
  edit: Pencil
} as const satisfies Record<string, LucideIcon>

export type IconName = keyof typeof icons

/** Colour by token name (`ink2`), or a raw colour a library hands over (tab bar tints). */
type IconColor = keyof Colors | (string & {})

export function Icon({
  name,
  size = 'md',
  color = 'ink',
  filled = false,
  testID
}: {
  name: IconName
  size?: keyof typeof iconSize | number
  color?: IconColor
  /** Fill the shape with the stroke colour (a pinned star, the stop square). */
  filled?: boolean
  testID?: string
}) {
  const { colors } = useTheme()
  const Glyph = icons[name]
  const stroke = color in colors ? colors[color as keyof Colors] : color
  const px = typeof size === 'number' ? size : iconSize[size]
  return (
    <Glyph
      size={px}
      color={stroke}
      strokeWidth={ICON_STROKE}
      fill={filled ? stroke : 'none'}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      testID={testID ?? `icon-${name}`}
    />
  )
}

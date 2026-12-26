import { Clapperboard, UserRound } from 'lucide-react'
import type { RegisteredExtensionNodeType } from '@/desktop/desktop-bridge'
import { AudioNodeIcon, ImageNodeIcon, TextNodeIcon, VideoNodeIcon } from './nodes/NodeTypeIcons'
import { BASIC_NODES, type BasicNodeType, type ProjectNodeItem } from './nodeDefinitionCatalog'

export interface NodeMenuItem {
  key: string
  type: BasicNodeType
  label: string
  sub: string
  description?: string
  project?: ProjectNodeItem
  extension?: RegisteredExtensionNodeType
}

const icons = {
  text: TextNodeIcon, image: ImageNodeIcon, video: VideoNodeIcon, audio: AudioNodeIcon,
  compose: Clapperboard, director: Clapperboard,
}

export function nodeMenuIcon(item: NodeMenuItem) {
  return item.sub === 'digital-human' || item.label.includes('数字人') ? UserRound : icons[item.type]
}

// Keep the original descriptors so equal labels never change which factory runs.
export function nodeMenuItems(
  basics: ReadonlyArray<{ type: BasicNodeType; label: string }> = BASIC_NODES,
  extensions: RegisteredExtensionNodeType[] = [],
  projects: ProjectNodeItem[] = [],
): NodeMenuItem[] {
  return [
    ...basics.map(({ type, label }) => ({ key: type, type, label, sub: type })),
    ...extensions.map(extension => ({
      key: JSON.stringify(['extension', extension.extensionId, extension.id]), type: extension.baseType,
      label: extension.title, sub: extension.id, description: extension.description, extension,
    })),
    ...projects.map(project => {
      const { id, name, data, description } = project.component
      return { key: JSON.stringify(['project', project.packageId, id]), type: data.baseType,
        label: name, sub: id === 'node' ? data.baseType : id, description, project }
    }),
  ]
}

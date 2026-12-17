import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from '@dnd-kit/core'
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { GripVertical } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

export function Sortable<T extends { id: string }>({ items, move, label, children, disabled, canMove }: {
  items: T[]
  move: (next: T[]) => void
  label: (item: T) => string
  children: (item: T, handle: ReactNode, index: number) => ReactNode
  disabled?: boolean
  canMove?: (item: T) => boolean
}) {
  const movable = canMove ? items.filter(canMove) : items
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }))
  return <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={({ active, over }) => {
    if (!over || active.id === over.id) return
    const from = movable.findIndex(i => i.id === active.id)
    const to = movable.findIndex(i => i.id === over.id)
    if (from >= 0 && to >= 0) move(arrayMove(movable, from, to))
  }}>
    <SortableContext items={movable} strategy={verticalListSortingStrategy} disabled={disabled || movable.length < 2}>
      {items.map((item, index) => canMove && !canMove(item)
        ? <div key={item.id}>{children(item, null, index)}</div>
        : <Row key={item.id} id={item.id} name={label(item)}>
        {handle => children(item, handle, index)}
      </Row>)}
    </SortableContext>
  </DndContext>
}

function Row({ id, name, children }: { id: string; name: string; children: (handle: ReactNode) => ReactNode }) {
  const { t } = useTranslation()
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({ id })
  return <div ref={setNodeRef} className="relative min-w-0 bg-card rounded-xl" style={{ transform: CSS.Translate.toString(transform), transition, zIndex: isDragging ? 10 : undefined }}>
    {children(<Button type="button" ref={setActivatorNodeRef} variant="ghost" size="icon-sm"
      className="touch-none cursor-grab text-muted-foreground" {...attributes} {...listeners}
      aria-label={t('automations.move', { name })}><GripVertical /></Button>)}
  </div>
}

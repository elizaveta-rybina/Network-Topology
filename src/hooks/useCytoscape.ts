import type { Core, ElementDefinition } from 'cytoscape'
import { useEffect, useRef } from 'react'
import createCytoscapeInstance from '../utils/createCytoscapeInstance'
import type { ApiConnection, ApiNode } from '../types/topology'
import { getTopologyStyles } from '../styles/topologyStyles'
import useCytoscapeElements, { trackExpandCollapseState } from './useCytoscapeElements'
import registerCytoscapeEvents from './useCytoscapeEvents'

interface UseCytoscapeProps {
  containerRef: React.RefObject<HTMLDivElement | null>
  elements: ElementDefinition[]
  theme?: 'light' | 'dark'
  onElementClick?: (element: ApiNode | ApiConnection | null) => void
  focusNodeId?: string | null
  highlightNodeIds?: string[]
  hierarchyMode?: boolean
  /** Инстанс графа нужен только в графическом режиме (иначе — табличный просмотр). */
  enabled?: boolean
}

export const useCytoscape = ({ containerRef, elements, theme = 'light', onElementClick, focusNodeId, highlightNodeIds = [], hierarchyMode = false, enabled = true }: UseCytoscapeProps) => {
  const cyRef = useRef<Core | null>(null)
  const onElementClickRef = useRef<((el: ApiNode | ApiConnection | null) => void) | null>(null)
  useEffect(() => { onElementClickRef.current = onElementClick ?? null }, [onElementClick])

  useEffect(() => {
    if (!enabled) return
    const container = containerRef.current
    if (!container) return

    const cy = createCytoscapeInstance(container, theme)
    cyRef.current = cy
    trackExpandCollapseState(cy)

    const unregister = registerCytoscapeEvents(cy, onElementClickRef)

    return () => {
      try { unregister() } catch { /* Обработчики уже сняты при разрушении графа. */ }
      try { cy.destroy() } catch { /* Экземпляр графа уже разрушен. */ }
      cyRef.current = null
    }
  }, [containerRef, theme, enabled])

  useEffect(() => {
    const cy = cyRef.current
    if (!cy) return
    cy.style(getTopologyStyles(theme))
  }, [theme])

  const { isGraphReady } = useCytoscapeElements(cyRef, elements, focusNodeId, highlightNodeIds, hierarchyMode)

  return { cyRef, isGraphReady }
}

export default useCytoscape
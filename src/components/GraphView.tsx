import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { Note, GraphNode, GraphLink } from '../types';
import { getNoteLinks } from '../services/storage';

interface GraphViewProps {
  notes: Note[];
  onNodeClick: (noteId: string) => void;
}

const GraphView: React.FC<GraphViewProps> = ({ notes, onNodeClick }) => {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const onNodeClickRef = useRef(onNodeClick);
  onNodeClickRef.current = onNodeClick;

  const [dimensions, setDimensions] = useState({ width: 800, height: 600 });

  // Handle Resize
  useEffect(() => {
    if (!containerRef.current) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
          setDimensions({
            width: entry.contentRect.width,
            height: entry.contentRect.height,
          });
        }
      }
    });

    observer.observe(containerRef.current);

    if (containerRef.current.clientWidth > 0 && containerRef.current.clientHeight > 0) {
      setDimensions({
        width: containerRef.current.clientWidth,
        height: containerRef.current.clientHeight,
      });
    }

    return () => observer.disconnect();
  }, []);

  const rawLinks = useMemo(() => getNoteLinks(notes), [notes]);

  // Stabilize D3 simulation against unrelated body edits when graph topology hasn't changed.
  const topologyKey = useMemo(() => {
    const nodeSig = notes.map((n) => `${n.id}:${n.title}`).join('\n');
    const linkSig = rawLinks.map((l) => `${l.source}->${l.target}`).join('\n');
    return `${nodeSig}\n---\n${linkSig}`;
  }, [notes, rawLinks]);

  const topologyRef = useRef({ notes, rawLinks });
  topologyRef.current = { notes, rawLinks };

  useEffect(() => {
    const currentNotes = topologyRef.current.notes;
    const currentRawLinks = topologyRef.current.rawLinks;
    if (!svgRef.current || currentNotes.length === 0) return;

    const nodes: GraphNode[] = currentNotes.map((n) => ({
      id: n.id,
      title: n.title,
      group: 1,
      x: dimensions.width / 2 + (Math.random() - 0.5) * 50,
      y: dimensions.height / 2 + (Math.random() - 0.5) * 50,
    }));

    const links: GraphLink[] = currentRawLinks.map((l) => ({
      source: l.source,
      target: l.target,
    }));

    d3.select(svgRef.current).selectAll('*').remove();

    const svg = d3
      .select(svgRef.current)
      .attr('viewBox', [0, 0, dimensions.width, dimensions.height])
      .style('font-family', 'sans-serif');

    const g = svg.append('g');
    const zoom = d3
      .zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.1, 4])
      .on('zoom', (event) => {
        g.attr('transform', event.transform);
      });
    svg.call(zoom);

    const simulation = d3
      .forceSimulation<GraphNode>(nodes)
      .force('link', d3.forceLink<GraphNode, GraphLink>(links).id((d) => d.id).distance(100))
      .force('charge', d3.forceManyBody().strength(-300))
      .force('center', d3.forceCenter(dimensions.width / 2, dimensions.height / 2))
      .force('collide', d3.forceCollide().radius(30));

    const link = g
      .append('g')
      .attr('stroke', '#555')
      .attr('stroke-opacity', 0.6)
      .selectAll('line')
      .data(links)
      .join('line')
      .attr('stroke-width', 1.5);

    const node = g
      .append('g')
      .attr('stroke', '#fff')
      .attr('stroke-width', 1.5)
      .selectAll('g')
      .data(nodes)
      .join('g')
      .call(
        d3
          .drag<SVGGElement, GraphNode>()
          .on('start', dragstarted)
          .on('drag', dragged)
          .on('end', dragended)
      );

    node
      .append('circle')
      .attr('r', 8)
      .attr('fill', '#7c3aed')
      .attr('cursor', 'pointer')
      .on('click', (event, d) => {
        if (event.defaultPrevented) return;
        event.stopPropagation();
        onNodeClickRef.current(d.id);
      })
      .on('touchend', (event, d) => {
        if (event.defaultPrevented) return;
        event.stopPropagation();
        event.preventDefault();
        onNodeClickRef.current(d.id);
      })
      .on('mouseover', function () {
        d3.select(this).attr('fill', '#a78bfa');
      })
      .on('mouseout', function () {
        d3.select(this).attr('fill', '#7c3aed');
      });

    const text = node
      .append('text')
      .text((d) => d.title)
      .attr('x', 12)
      .attr('y', 4)
      .style('font-size', '13px')
      .style('pointer-events', 'none')
      .attr('stroke', 'none')
      .attr('fill', '#e2e8f0');

    text
      .clone(true)
      .lower()
      .attr('fill', 'none')
      .attr('stroke', '#121317')
      .attr('stroke-width', 4)
      .attr('stroke-linejoin', 'round');

    simulation.on('tick', () => {
      link
        .attr('x1', (d) => (d.source as GraphNode).x!)
        .attr('y1', (d) => (d.source as GraphNode).y!)
        .attr('x2', (d) => (d.target as GraphNode).x!)
        .attr('y2', (d) => (d.target as GraphNode).y!);

      node.attr('transform', (d) => `translate(${d.x},${d.y})`);
    });

    function dragstarted(event: any, d: GraphNode) {
      if (!event.active) simulation.alphaTarget(0.3).restart();
      d.fx = d.x;
      d.fy = d.y;
    }

    function dragged(event: any, d: GraphNode) {
      d.fx = event.x;
      d.fy = event.y;
    }

    function dragended(event: any, d: GraphNode) {
      if (!event.active) simulation.alphaTarget(0);
      d.fx = null;
      d.fy = null;
    }

    return () => {
      simulation.stop();
    };
  }, [topologyKey, dimensions]);

  return (
    <div ref={containerRef} className="w-full h-full bg-transparent overflow-hidden relative">
      <div className="absolute top-4 right-4 bg-[#171326]/90 p-2 rounded-lg text-xs text-gray-400 z-10 border border-obsidian-border/50 shadow-lg">
        {notes.length} Nodes • {rawLinks.length} Links
      </div>
      <svg ref={svgRef} className="w-full h-full"></svg>
    </div>
  );
};

export default React.memo(GraphView);

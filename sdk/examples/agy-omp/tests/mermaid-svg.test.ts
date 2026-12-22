import { describe, expect, test } from 'bun:test';
import { renderMermaidToSvg } from '../src/ui/mermaid-svg.ts';

describe('Pure-TS Mermaid -> OMP SVG renderer', () => {
   test('renders flowchart TD and LR with node shapes and labeled edges', () => {
      const src = `
      flowchart LR
        A["User Prompt"] --> B{Orchestrator}
        B -->|Plan| C(Neon High)
        B -.->|Execute| D((Helium))
    `;
      const res = renderMermaidToSvg(src, true, 860);
      expect(res).not.toBeNull();
      expect(res!.svg).toContain('<svg xmlns=');
      expect(res!.svg).toContain('User Prompt');
      expect(res!.svg).toContain('Orchestrator');
      expect(res!.svg).toContain('Neon High');
      expect(res!.svg).toContain('Helium');
      expect(res!.svg).toContain('Plan');
      expect(res!.svg).toContain('Execute');
   });

   test('renders sequenceDiagram participants and arrows', () => {
      const src = `
      sequenceDiagram
        participant U as User
        participant P as agy-acp-omp
        participant A as agy acp
        U->>P: Send prompt
        P->>A: Forward JSON-RPC
        A-->>P: Stream markdown + SVG
    `;
      const res = renderMermaidToSvg(src, false, 860);
      expect(res).not.toBeNull();
      expect(res!.alt).toBe('Mermaid Sequence Diagram');
      expect(res!.svg).toContain('agy-acp-omp');
      expect(res!.svg).toContain('Forward JSON-RPC');
      expect(res!.svg).toContain('Stream markdown');
   });

   test('renders stateDiagram-v2 and xychart-beta', () => {
      const stateRes = renderMermaidToSvg(
         `
      stateDiagram-v2
        [*] --> Idle
        Idle --> Working : prompt
        Working --> Idle : done
      `,
         true
      );
      expect(stateRes).not.toBeNull();
      expect(stateRes!.alt).toBe('Mermaid State Diagram');
      expect(stateRes!.svg).toContain('Working');

      const xyRes = renderMermaidToSvg(
         `
      xychart-beta
        title "Throughput Trend"
        x-axis ["W1", "W2", "W3"]
        bar [42, 55, 61]
        line [40, 52, 59]
      `,
         true
      );
      expect(xyRes).not.toBeNull();
      expect(xyRes!.alt).toBe('Throughput Trend');
      expect(xyRes!.svg).toContain('Throughput Trend');
      expect(xyRes!.svg).toContain('<polyline');
      expect(xyRes!.svg).toContain('<rect');
   });

   test('returns null safely on unsupported or empty diagrams', () => {
      expect(renderMermaidToSvg('gantt\n  title Schedule', true)).toBeNull();
      expect(renderMermaidToSvg('', true)).toBeNull();
   });
});

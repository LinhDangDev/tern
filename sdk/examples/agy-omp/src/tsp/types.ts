export type TspNodeProps = Record<string, unknown>;

export interface TspNode {
   id: string;
   k: string;
   p?: TspNodeProps;
   c?: TspNode[];
}

export type TspOp =
   | ['add', string, string, string | null, TspNode]
   | ['set', string, Record<string, unknown>]
   | ['text', string, 'append' | 'replace', string]
   | ['splice', string, number, number, string]
   | ['move', string, string, string | null]
   | ['del', string]
   | ['settle', string]
   | ['focus', string | null]
   | ['reveal', string, 'start' | 'end' | 'nearest']
   | ['scroll', string, 'line-up' | 'line-down' | 'page-up' | 'page-down' | 'start' | 'end']
   | ['suspend']
   | ['resume'];

export interface TspHelloReply {
   r: 'hello';
   v: number;
   term?: string;
   ver?: string;
   kinds?: string[];
   features?: string[];
   apc?: number;
   credits?: number;
   cols?: number;
   cell?: { w: number; h: number };
   dark?: boolean;
   hour12?: boolean;
}

export interface TspEvent {
   ev: string;
   sf?: string;
   s?: number;
   op?: number;
   id?: string;
   item?: string;
   act?: string;
   value?: unknown;
   values?: Record<string, unknown>;
   checked?: boolean;
   collapsed?: boolean;
   open?: boolean;
   from?: number;
   to?: number;
   text?: string;
   cursor?: number;
   len?: number;
   cols?: number;
   rows?: number;
   dark?: boolean;
   shown?: boolean;
   visible?: boolean;
   features?: string[];
   sheet?: string;
   msg?: string;
   ids?: string[];
   mods?: string[];
   [key: string]: unknown;
}

export interface KeyEvent {
   name: string;
   text?: string;
   ctrl: boolean;
   alt: boolean;
   shift: boolean;
   meta: boolean;
}

export type ParsedInput =
   | { type: 'tsp-reply'; payload: TspHelloReply | Record<string, unknown> }
   | { type: 'tsp-event'; payload: TspEvent }
   | { type: 'da1' }
   | { type: 'paste'; text: string }
   | { type: 'key'; key: KeyEvent };

export interface SurfaceOpenOptions {
   id: string;
   mode?: 'inline' | 'screen' | 'flow';
   title?: string;
   role?: string;
   chat?: boolean;
   font?: 'mono' | 'sans';
   listen?: boolean;
   closable?: boolean;
   adopt?: boolean;
}

export interface SurfaceRegions {
   main?: TspNode;
   dock?: TspNode;
   layer?: TspNode;
}

export interface TspClientOptions {
   app?: string;
   ver?: string;
}

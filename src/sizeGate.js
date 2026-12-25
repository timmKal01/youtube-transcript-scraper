// Keeps a run inside its memory. A transcript is held several times over while it's parsed and saved (caption file,
// timed lines, JSON, compressed copy), so a few 10-hour videos at once could fill a 256 MB run and get it killed.
// Each transcript asks for room by size before it's parsed; short ones never wait.

/** Characters of caption file that may be in work at once, per MB of run memory (measured 2026-12-25, see PRICING.md). */
const UNITS_PER_MB = 12_000;

/** How much room a caption file needs: letters outside Latin-1 take 2 bytes each, and an SRT copy adds about half. */
export function captionUnits(xml, { srt = false } = {}) {
    const wide = /[^\u0000-\u00ff]/.test(xml) ? 2 : 1;
    return Math.ceil(xml.length * wide * (srt ? 1.5 : 1));
}

export function capacityFor(memoryMbytes) {
    const mb = Number(memoryMbytes);
    return (Number.isFinite(mb) && mb > 0 ? mb : 256) * UNITS_PER_MB;
}

export class SizeGate {
    constructor(capacity) {
        this.capacity = capacity;
        this.used = 0;
        this.waiting = [];
        this.waits = 0;
    }

    /** Waits for room, in order. Something bigger than the whole gate goes alone. Returns the function that frees it. */
    async enter(units) {
        const size = Math.min(Math.max(0, units), this.capacity);
        if (this.waiting.length || this.used + size > this.capacity) {
            this.waits++;
            await new Promise((resolve) => { this.waiting.push({ size, resolve }); });
        } else {
            this.used += size;
        }
        let left = false;
        return () => {
            if (left) return;
            left = true;
            this.used -= size;
            while (this.waiting.length && this.used + this.waiting[0].size <= this.capacity) {
                const nextIn = this.waiting.shift();
                this.used += nextIn.size;
                nextIn.resolve();
            }
        };
    }
}

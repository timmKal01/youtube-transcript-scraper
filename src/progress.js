// What a run has already delivered, so a run that starts again carries on instead of starting over.
//
// Apify can move a long run to another machine, which starts main.js again with the same input and storage. Saved rows
// survive that, so they are the record of what's done: they're read back at the start of every run (none on a new run).
// Two things are kept in the run's key-value store on top: the list of videos (a channel or search listed again could
// differ), and, when a move is announced, what was done by then (new rows can take a moment to show up when read back).

export const STATE_KEY = 'RUN_STATE';
export const ROW_FIELDS = ['rowType', 'videoId', 'found', 'wordCount', 'reason', 'source', 'sourceInput'];
const PAGE = 250;

/** A video's outcome as one number: its word count, or one of these. */
const NO_TRANSCRIPT = -1;
const FAILED = -2;

function outcomeOf(row) {
    if (row.found) return row.wordCount ?? 0;
    return /again later/i.test(row.reason ?? '') ? FAILED : NO_TRANSCRIPT;
}

const reportKey = (row) => (row.rowType === 'error' ? `${row.source ?? ''}|${row.sourceInput ?? ''}` : row.rowType);

/** The videos to transcribe, with each source (channel, playlist, search...) written once. */
function packJobs(jobs) {
    const sources = [];
    const index = new Map();
    const videos = jobs.map(({ videoId, ...source }) => {
        const key = JSON.stringify(source);
        if (!index.has(key)) index.set(key, sources.push(source) - 1);
        return [videoId, index.get(key)];
    });
    return { sources, videos };
}
const unpackJobs = ({ sources, videos }) => videos.map(([videoId, i]) => ({ videoId, ...sources[i] }));

export class Progress {
    constructor() {
        this.outcomes = new Map();
        this.reported = new Set();
        this.rowsSaved = 0;
        this.restarted = false;
        this.plan = null;
    }

    /**
     * @param {object|null} state the saved RUN_STATE, if any
     * @param {(offset: number, limit: number) => Promise<object[]>} readRows the run's own saved rows, oldest first
     */
    static async load(state, readRows) {
        const p = new Progress();
        if (state) {
            p.restarted = true;
            p.outcomes = new Map(state.done);
            p.reported = new Set(state.reported);
            p.rowsSaved = state.rowsSaved;
            p.plan = state.plan;
        }
        let rows;
        do {
            rows = await readRows(p.rowsSaved, PAGE);
            for (const row of rows) p.add(row);
            if (rows.length) p.restarted = true;
        } while (rows.length === PAGE);
        return p;
    }

    /** Call once per saved row. */
    add(row) {
        this.rowsSaved++;
        if (row.rowType === 'transcript') this.outcomes.set(row.videoId, outcomeOf(row));
        else this.reported.add(reportKey(row));
    }

    has(videoId) {
        return this.outcomes.has(videoId);
    }

    /** True when this error or note row was saved before a restart. */
    hasReported(row) {
        return this.restarted && this.reported.has(reportKey(row));
    }

    /** IDs of the videos whose transcript was delivered, in order. */
    delivered() {
        return [...this.outcomes].filter(([, o]) => o >= 0).map(([id]) => id);
    }

    totals() {
        const t = { processed: this.outcomes.size, transcripts: 0, noTranscript: 0, errors: 0, words: 0 };
        for (const o of this.outcomes.values()) {
            if (o >= 0) {
                t.transcripts++;
                t.words += o;
            } else if (o === FAILED) t.errors++;
            else t.noTranscript++;
        }
        return t;
    }

    /** @param {object} counts summary numbers that come from listing the videos */
    setPlan(jobs, counts) {
        this.plan = { ...packJobs(jobs), counts };
    }

    plannedJobs() {
        return unpackJobs(this.plan);
    }

    toState() {
        return { plan: this.plan, done: [...this.outcomes], reported: [...this.reported], rowsSaved: this.rowsSaved };
    }
}

/** Milliseconds shared by the dashboard stylesheet and the embedded client.
 * Network timeouts, debounce windows and polling are independent of motion. */
export const MOTION = {
    press: 60,
    release: 120,
    select: 140,
    enter: 160,
    exit: 120,
    spin: 800,
    copy: 1400,
    notice: 2600,
} as const;

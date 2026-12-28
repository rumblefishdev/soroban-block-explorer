import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';

// How long a test waits for an element to show up. On a busy CI machine the
// first render of a page took more than the default second.
configure({ asyncUtilTimeout: 5_000 });

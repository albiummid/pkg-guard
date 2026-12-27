// The PyPI Ecosystem adapter. Not implemented yet.
import { stubAdapter } from '../stub';

export const pypiAdapter = stubAdapter('PyPI', ['pyproject.toml', 'requirements.txt', 'Pipfile'], 'pip');

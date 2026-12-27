// The crates.io Ecosystem adapter. Not implemented yet.
import { stubAdapter } from '../stub';

export const cargoAdapter = stubAdapter('crates.io', ['Cargo.toml'], 'cargo');

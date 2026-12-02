#!/usr/bin/env node
// Reproducible 3D asset optimization pipeline:
//   Blender 5.2 (--background) -> semantic layer split + per-material decimation + vertex-color baking
//   -> @gltf-transform + meshoptimizer (EXT_meshopt_compression) -> web/public/models/{pieces,tiles}.glb
//
// Usage:
//   pnpm build:models [--upstream <dir>] [--blender <exe>]

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, meshopt, prune, weld } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'web', 'public', 'models');

const DEFAULT_UPSTREAM =
  process.env.ISLE_UPSTREAM_MODELS_DIR ??
  'C:\\Users\\zhang\\.copilot\\session-state\\8a77599d-46ab-48d1-8714-6bdf82db81e8\\files';

const BLENDER_CANDIDATES = [
  process.env.BLENDER_BIN,
  'C:\\Program Files\\Blender Foundation\\Blender 5.2\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 5.1\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 5.0\\blender.exe',
  'blender',
].filter(Boolean);

function parseArgs(argv) {
  let upstream = DEFAULT_UPSTREAM;
  let blender = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--upstream' && argv[i + 1]) upstream = resolve(argv[++i]);
    else if (argv[i] === '--blender' && argv[i + 1]) blender = argv[++i];
  }
  return { upstream, blender };
}

function findBlender(explicit) {
  const list = explicit ? [explicit] : BLENDER_CANDIDATES;
  for (const bin of list) {
    if (bin.includes('\\') || bin.includes('/')) {
      if (existsSync(bin)) return bin;
    } else {
      const probe = spawnSync(bin, ['--version'], { stdio: 'ignore' });
      if (probe.status === 0) return bin;
    }
  }
  throw new Error(
    `Blender executable not found. Set BLENDER_BIN or pass --blender <path>. Checked: ${list.join(', ')}`,
  );
}

/**
 * Asset catalog: automatically prioritizes `workshops/<folder>/<name>.glb` (or any `.glb` dropped in
 * that workshop directory by parallel 3D modeling sessions), seamlessly falling back to `isle-settlers-catan-kit.glb`.
 */
const PIECE_SPECS = [
  { name: 'Piece_City', folder: '01-city', targetTris: 4100 },
  { name: 'Piece_Settlement', folder: '02-settlement', targetTris: 3300 },
  { name: 'Piece_Metropolis', folder: '03-metropolis', targetTris: 4200 },
  { name: 'Piece_Knight', folder: '04-knight', targetTris: 3200 },
  { name: 'Piece_Ship', folder: '05-ship', targetTris: 3400 },
  { name: 'Piece_PirateShip', folder: '06-pirate-ship', targetTris: 3800 },
  { name: 'Piece_Robber', folder: '07-robber', targetTris: 2600 },
  { name: 'Piece_Road', folder: '08-road', targetTris: 1800 },
  { name: 'Piece_Camel', folder: '18-camel', targetTris: 3200 },
  { name: 'Piece_Bridge', folder: '19-bridge', targetTris: 3600 },
  { name: 'Piece_BarbarianShip', folder: '23-barbarian-ship', targetTris: 4350 },
  { name: 'Prop_KnightBanner', folder: '24-knight-banner', targetTris: 3500 },
  { name: 'Prop_DiceSet', folder: '25-dice-set', targetTris: 3600 },
  { name: 'Prop_ResourceBundles', folder: '26-resource-bundles', targetTris: 6400 },
  { name: 'Prop_TabletopRitual', folder: '30-tabletop-ritual', targetTris: 3200, optional: true },
];

const TILE_SPECS = [
  { name: 'Tile_Hills', folder: '09-hills', targetTris: 4100 },
  { name: 'Tile_Fields', folder: '10-fields', targetTris: 4300 },
  { name: 'Tile_Forest', folder: '11-forest', targetTris: 4200 },
  { name: 'Tile_Pasture', folder: '12-pasture', targetTris: 4400 },
  { name: 'Tile_Mountains', folder: '13-mountains', targetTris: 4500 },
  { name: 'Tile_Desert', folder: '14-desert', targetTris: 3800 },
  { name: 'Tile_Gold', folder: '15-gold', targetTris: 4400 },
  { name: 'Tile_Fog', folder: '16-fog', targetTris: 4300 },
  { name: 'Prop_Harbor', folder: '17-harbor', targetTris: 4100 },
  { name: 'Prop_PirateLair', folder: '20-pirate-lair', targetTris: 3800 },
  { name: 'Prop_SpiceVillage', folder: '21-spice-village', targetTris: 3600 },
  { name: 'Prop_FishShoal', folder: '22-fish-shoal', targetTris: 3600 },
  { name: 'Prop_BoardFrame', folder: '27-board-frame', targetTris: 3400, optional: true },
  { name: 'Tile_Sea', folder: '28-sea-tile', targetTris: 3400, optional: true },
  { name: 'Prop_NumberTokens', folder: '29-number-tokens', targetTris: 2400, optional: true },
];

const MAX_TOTAL_PACK_BYTES = Math.round(2.5 * 1024 * 1024);

function resolveAssetSource(upstream, kitGlb, spec) {
  const wsDir = join(upstream, 'workshops', spec.folder);
  const blendCandidate = join(wsDir, 'workshop.blend');
  const blendPath = existsSync(blendCandidate) ? blendCandidate : null;

  const exactGlb = join(wsDir, `${spec.name}.glb`);
  if (existsSync(exactGlb)) {
    return { ...spec, sourceGlb: exactGlb, fromKit: false, blendPath };
  }

  if (existsSync(wsDir)) {
    const glbs = readdirSync(wsDir).filter((f) => f.toLowerCase().endsWith('.glb'));
    if (glbs.length > 0) {
      return { ...spec, sourceGlb: join(wsDir, glbs[0]), fromKit: false, blendPath };
    }
  }

  if (spec.optional) {
    console.log(`  [optional] Skipping ${spec.name} (${spec.folder} GLB not yet generated)`);
    return null;
  }

  if (!existsSync(kitGlb)) {
    throw new Error(`Missing both workshop GLB (${exactGlb}) and fallback kit (${kitGlb}) for ${spec.name}`);
  }
  return { ...spec, sourceGlb: kitGlb, fromKit: true, blendPath };
}

async function optimizeWithMeshopt(io, inGlb, outGlb) {
  const doc = await io.read(inGlb);
  await doc.transform(
    dedup(),
    prune({ keepExtras: true, keepLeaves: true }),
    weld(),
    meshopt({ encoder: MeshoptEncoder, level: 'high' }),
  );
  await io.write(outGlb, doc);
}

async function main() {
  const { upstream, blender: explicitBlender } = parseArgs(process.argv.slice(2));
  const blenderBin = findBlender(explicitBlender);
  const kitGlb = join(upstream, 'isle-settlers-catan-kit.glb');

  console.log(`Using Blender:  ${blenderBin}`);
  console.log(`Upstream root:  ${upstream}`);

  const tempDir = mkdtempSync(join(tmpdir(), 'isle-models-'));
  try {
    const rawPiecesGlb = join(tempDir, 'raw_pieces.glb');
    const rawTilesGlb = join(tempDir, 'raw_tiles.glb');
    const statsJson = join(tempDir, 'stats.json');
    const cfgJson = join(tempDir, 'config.json');

    const piecesAssets = PIECE_SPECS.map((s) => resolveAssetSource(upstream, kitGlb, s)).filter(Boolean);
    const tilesAssets = TILE_SPECS.map((s) => resolveAssetSource(upstream, kitGlb, s)).filter(Boolean);

    writeFileSync(
      cfgJson,
      JSON.stringify(
        {
          kitGlb,
          statsOutJson: statsJson,
          packs: [
            { name: 'pieces', rawOutGlb: rawPiecesGlb, assets: piecesAssets },
            { name: 'tiles', rawOutGlb: rawTilesGlb, assets: tilesAssets },
          ],
        },
        null,
        2,
      ),
    );

    const pyScript = join(root, 'scripts', 'blender_decimate.py');
    const res = spawnSync(
      blenderBin,
      ['--background', '--python-exit-code', '1', '--python', pyScript, '--', '--config', cfgJson],
      {
        cwd: root,
        stdio: 'inherit',
      },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`Blender decimation failed with exit code ${res.status}`);
    }

    await MeshoptEncoder.ready;
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
      'meshopt.encoder': MeshoptEncoder,
    });

    mkdirSync(outDir, { recursive: true });
    const outPiecesGlb = join(outDir, 'pieces.glb');
    const outTilesGlb = join(outDir, 'tiles.glb');

    await optimizeWithMeshopt(io, rawPiecesGlb, outPiecesGlb);
    await optimizeWithMeshopt(io, rawTilesGlb, outTilesGlb);

    const piecesBuf = readFileSync(outPiecesGlb);
    const tilesBuf = readFileSync(outTilesGlb);
    const piecesBytes = piecesBuf.byteLength;
    const tilesBytes = tilesBuf.byteLength;
    const totalBytes = piecesBytes + tilesBytes;
    const packHash = createHash('sha256').update(piecesBuf).update(tilesBuf).digest('hex').slice(0, 10);
    const stats = JSON.parse(readFileSync(statsJson, 'utf8'));

    const manifest = {
      version: 1,
      hash: packHash,
      compression: 'EXT_meshopt_compression',
      packs: {
        pieces: { file: 'pieces.glb', bytes: piecesBytes },
        tiles: { file: 'tiles.glb', bytes: tilesBytes },
      },
      totalBytes,
      assets: stats,
    };
    writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(
      join(root, 'web', 'src', 'board', 'model-version.ts'),
      `// Auto-generated by scripts/build-models.mjs — cache-busts Service Worker & CDN on GLB updates.\nexport const MODEL_PACK_VERSION = '${packHash}';\n`,
    );

    const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
    const mb = (n) => `${(n / (1024 * 1024)).toFixed(2)} MB`;
    console.log('\n=== 3D Asset Pack Summary ===');
    console.log(`  pieces.glb : ${kb(piecesBytes)}`);
    console.log(`  tiles.glb  : ${kb(tilesBytes)}`);
    console.log(`  TOTAL      : ${mb(totalBytes)} (${totalBytes.toLocaleString()} bytes)`);

    if (totalBytes > MAX_TOTAL_PACK_BYTES) {
      throw new Error(`Compressed 3D pack (${mb(totalBytes)}) exceeds 2.50 MB ceiling!`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

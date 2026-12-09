#!/usr/bin/env node
// Create or reactivate the Kamonyi > Rugarika > Kipse/Shell hierarchy.
// Preview is read-only; --apply makes idempotent, non-destructive changes.
const fs = require('fs');
const path = require('path');

if (!process.env.DATABASE_URL) {
  const environmentFile = [path.join(__dirname, '..', '.env'), path.join(__dirname, '..', '..', '.env')]
    .find((file) => fs.existsSync(file));
  if (environmentFile) {
    const line = fs.readFileSync(environmentFile, 'utf8').split(/\r?\n/)
      .find((value) => /^\s*(?:export\s+)?DATABASE_URL\s*=/.test(value));
    if (line) {
      let value = line.replace(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*/, '').trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      process.env.DATABASE_URL = value;
    }
  }
}

const prisma = require('../AgentsService/src/utils/prisma');
const hierarchy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'rugarika-hierarchy.json'), 'utf8'));
const apply = process.argv.includes('--apply');
let previewIdCounter = 0;
const normalize = (value) => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .trim().toLocaleLowerCase('en').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ');
const changes = { created: [], reactivated: [], unchanged: [] };

function oneOrNone(rows, label) {
  if (rows.length > 1) throw new Error(`Multiple territory rows match ${label}; no data was changed.`);
  return rows[0] || null;
}

async function ensureTerritory(client, { type, parentId, name, code, aliases = [] }) {
  const siblings = await client.territory.findMany({
    where: { type, parentId },
    select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true },
  });
  const names = new Set([name, ...aliases].map(normalize));
  const byName = oneOrNone(siblings.filter((row) => names.has(normalize(row.name))), `${type} ${name}`);
  const byCode = await client.territory.findUnique({
    where: { code },
    select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true },
  });
  if (byCode && (byCode.type !== type || byCode.parentId !== parentId)) {
    throw new Error(`Territory code ${code} already belongs to a different hierarchy; no data was changed.`);
  }
  if (byCode && byName && byCode.id !== byName.id) {
    throw new Error(`Both a name match and a code match exist for ${type} ${name}; no data was changed.`);
  }

  const current = byName || byCode;
  if (!current) {
    changes.created.push(`${type}: ${name}`);
    if (!apply) {
      previewIdCounter += 1;
      return {
        id: `00000000-0000-4000-8000-${String(previewIdCounter).padStart(12, '0')}`,
        name, type, parentId, code, isActive: true,
      };
    }
    return client.territory.create({
      data: { name, code, type, parentId, isActive: true },
      select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true },
    });
  }

  if (!current.isActive) {
    changes.reactivated.push(`${type}: ${current.name}`);
    if (!apply) return { ...current, isActive: true };
    return client.territory.update({
      where: { id: current.id }, data: { isActive: true },
      select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true },
    });
  }

  changes.unchanged.push(`${type}: ${current.name}`);
  return current;
}

async function reconcile(client) {
  const districtRows = await client.territory.findMany({
    where: { type: 'DISTRICT' },
    select: { id: true, name: true, isActive: true },
  });
  const district = oneOrNone(districtRows.filter((row) => normalize(row.name) === normalize(hierarchy.district)), `district ${hierarchy.district}`);
  if (!district || !district.isActive) throw new Error(`Active district ${hierarchy.district} must exist before adding this hierarchy.`);

  const sectorAliases = hierarchy.sectorAliases || [];
  const sectors = await client.territory.findMany({
    where: { type: 'SECTOR', parentId: district.id },
    select: { id: true, name: true, isActive: true },
  });
  const sectorNames = new Set([hierarchy.sector, ...sectorAliases].map(normalize));
  const sector = oneOrNone(sectors.filter((row) => sectorNames.has(normalize(row.name))), `sector ${hierarchy.sector}`);
  if (!sector || !sector.isActive) throw new Error(`Active sector ${hierarchy.sector} must exist under ${hierarchy.district}.`);

  for (const cellData of hierarchy.cells) {
    const cell = await ensureTerritory(client, {
      type: 'CELL', parentId: sector.id, name: cellData.name,
      code: `MANUAL-RW-CELL-KAMONYI-RUGARIKA-${cellData.code}`,
    });
    for (const villageData of cellData.villages) {
      await ensureTerritory(client, {
        type: 'VILLAGE', parentId: cell.id, name: villageData.name,
        code: `MANUAL-RW-VILLAGE-KAMONYI-RUGARIKA-${cellData.code}-${villageData.code}`,
      });
    }
  }
}

async function main() {
  if (apply) await prisma.$transaction((tx) => reconcile(tx), { maxWait: 10000, timeout: 60000 });
  else await reconcile(prisma);
  console.log(JSON.stringify({
    mode: apply ? 'APPLIED' : 'PREVIEW ONLY',
    district: hierarchy.district,
    sector: hierarchy.sector,
    cells: hierarchy.cells.length,
    villages: hierarchy.cells.reduce((total, cell) => total + cell.villages.length, 0),
    created: changes.created,
    reactivated: changes.reactivated,
    unchanged: changes.unchanged.length,
  }, null, 2));
  if (!apply) console.log('\nNo territory data was changed. Re-run with --apply after reviewing the preview.');
}

main().catch((error) => {
  console.error(`Rugarika setup stopped: ${error.message}`);
  process.exitCode = 1;
}).finally(async () => prisma.$disconnect());

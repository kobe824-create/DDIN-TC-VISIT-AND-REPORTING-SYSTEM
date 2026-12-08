#!/usr/bin/env node
// Reconcile district/sector names against the user-provided Rwanda workbook.
// Safe by default: preview only. --apply creates missing rows or renames an
// unambiguous legacy sector in place, preserving territory IDs and references.
const fs = require('fs');
const path = require('path');
if (!process.env.DATABASE_URL) {
  const environmentFile = [path.join(__dirname, '..', '.env'), path.join(__dirname, '..', '..', '.env')].find((file) => fs.existsSync(file));
  if (environmentFile) {
    const databaseLine = fs.readFileSync(environmentFile, 'utf8').split(/\r?\n/).find((line) => /^\s*(?:export\s+)?DATABASE_URL\s*=/.test(line));
    if (databaseLine) {
      let value = databaseLine.replace(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*/, '').trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      process.env.DATABASE_URL = value;
    }
  }
}
const { authority, normalizeAreaName } = require('../shared/rwanda-territories');
const prisma = require('../AgentsService/src/utils/prisma');

const apply = process.argv.includes('--apply');
const provinceAliases = new Map([
  ['AMAJYARUGURU', ['NORTHERN', 'NORTHERN PROVINCE']],
  ['AMAJYEPFO', ['SOUTHERN', 'SOUTHERN PROVINCE']],
  ['IBURASIRAZUBA', ['EASTERN', 'EASTERN PROVINCE']],
  ['IBURENGERAZUBA', ['WESTERN', 'WESTERN PROVINCE']],
  ['UMUJI WA KIGALI', ['KIGALI CITY', 'CITY OF KIGALI']],
]);
const sectorAliases = new Map([
  ['BURERA|RUGENDABARI', ['RUGENGABALI', 'RUGENGABARI', 'RUGENDABAR']],
  ['BURERA|RUSARABUGE', ['RUSARABUYE']],
  ['KAMONYI|RUGALIKA', ['RUGARIKA']],
  ['KAYONZA|MWIRI', ['MWILI']],
  ['NYAMAGABE|KIBILIZI', ['KIBIRIZI']],
  ['RWAMAGANA|GISHARI', ['GISHALI']],
]);

function slug(value) {
  return normalizeAreaName(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
function byNormalized(items, name) { return items.filter((item) => normalizeAreaName(item.name) === normalizeAreaName(name)); }
function provinceMatch(provinces, name) {
  const aliases = provinceAliases.get(normalizeAreaName(name)) || [];
  return provinces.filter((row) => [name, ...aliases].some((candidate) => normalizeAreaName(candidate) === normalizeAreaName(row.name)));
}
function failIfAmbiguous(rows, label) {
  if (rows.length > 1) throw new Error(`Multiple existing rows match ${label}; no changes were made.`);
}

async function reconcile(client, shouldApply) {
  const initial = await client.territory.findMany({
    where: { type: { in: ['PROVINCE', 'DISTRICT', 'SECTOR'] } },
    select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true },
  });
  let provinces = initial.filter((row) => row.type === 'PROVINCE');
  let districts = initial.filter((row) => row.type === 'DISTRICT');
  let sectors = initial.filter((row) => row.type === 'SECTOR');
  const changes = { createProvinces: [], createDistricts: [], activateDistricts: [], moveDistricts: [], renameSectors: [], createSectors: [], keepUnlistedSectors: [] };

  for (const sourceDistrict of authority.districts) {
    let districtMatches = byNormalized(districts, sourceDistrict.name);
    failIfAmbiguous(districtMatches, `district ${sourceDistrict.name}`);
    let district = districtMatches[0] || null;
    let provinceRows = provinceMatch(provinces, sourceDistrict.province);
    failIfAmbiguous(provinceRows, `province ${sourceDistrict.province}`);
    let province = provinceRows[0] || null;
    if (!province) {
      const code = `RW-OFFICIAL-PROVINCE-${slug(sourceDistrict.province).toUpperCase()}`;
      if (!changes.createProvinces.some((row) => row.code === code)) changes.createProvinces.push({ name: sourceDistrict.province, code });
      if (shouldApply) {
        province = await client.territory.create({ data: { name: sourceDistrict.province, code, type: 'PROVINCE', isActive: true }, select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true } });
      } else province = { id: null, name: sourceDistrict.province, type: 'PROVINCE', parentId: null, code, isActive: true };
      provinces.push(province);
    }
    if (!district) {
      if (!province && !shouldApply) {
        // The preview still shows intended district/sector additions even if
        // its province has not yet been created.
      }
      const code = `RW-OFFICIAL-DISTRICT-${slug(sourceDistrict.name).toUpperCase()}`;
      changes.createDistricts.push({ name: sourceDistrict.name, province: sourceDistrict.province, code });
      if (shouldApply) {
        const resolvedProvince = province || provinceMatch(provinces, sourceDistrict.province)[0];
        if (!resolvedProvince) throw new Error(`Province ${sourceDistrict.province} could not be resolved.`);
        district = await client.territory.create({ data: { name: sourceDistrict.name, code, type: 'DISTRICT', parentId: resolvedProvince.id, isActive: true }, select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true } });
        districts.push(district);
      }
    } else if (province?.id && district.parentId !== province.id) {
      const oldProvince = provinces.find((row) => row.id === district.parentId);
      const oldProvinceIsAlias = oldProvince && provinceMatch([oldProvince], sourceDistrict.province).length === 1;
      if (!oldProvinceIsAlias) {
        changes.moveDistricts.push({ district: district.name, fromProvince: oldProvince?.name || 'unlinked', toProvince: province.name });
        if (shouldApply) await client.territory.update({ where: { id: district.id }, data: { parentId: province.id } });
      }
    }
    if (district && !district.isActive) {
      changes.activateDistricts.push({ id: district.id, name: district.name });
      if (shouldApply) await client.territory.update({ where: { id: district.id }, data: { isActive: true } });
      district.isActive = true;
    }

    const districtId = district?.id;
    for (const sectorName of sourceDistrict.sectors) {
      if (!districtId) {
        changes.createSectors.push({ district: sourceDistrict.name, name: sectorName });
        continue;
      }
      const sameDistrict = sectors.filter((row) => row.parentId === districtId);
      let matches = sameDistrict.filter((row) => normalizeAreaName(row.name) === normalizeAreaName(sectorName));
      failIfAmbiguous(matches, `sector ${sourceDistrict.name} / ${sectorName}`);
      let legacyMatch = false;
      if (!matches.length) {
        const aliases = sectorAliases.get(`${normalizeAreaName(sourceDistrict.name)}|${normalizeAreaName(sectorName)}`) || [];
        matches = sameDistrict.filter((row) => aliases.some((alias) => normalizeAreaName(alias) === normalizeAreaName(row.name)));
        failIfAmbiguous(matches, `legacy sector ${sourceDistrict.name} / ${sectorName}`);
        legacyMatch = matches.length === 1;
      }
      if (matches.length) {
        if (legacyMatch) {
          const row = matches[0];
          changes.renameSectors.push({ id: row.id, from: row.name, to: sectorName, district: sourceDistrict.name });
          if (shouldApply) await client.territory.update({ where: { id: row.id }, data: { name: sectorName, isActive: true } });
          row.name = sectorName;
          row.isActive = true;
        } else if (!matches[0].isActive) {
          changes.renameSectors.push({ id: matches[0].id, from: matches[0].name, to: sectorName, district: sourceDistrict.name, reactivate: true });
          if (shouldApply) await client.territory.update({ where: { id: matches[0].id }, data: { isActive: true } });
          matches[0].isActive = true;
        }
      } else {
        const code = `RW-OFFICIAL-SECTOR-${slug(sourceDistrict.name).toUpperCase()}-${slug(sectorName).toUpperCase()}`;
        changes.createSectors.push({ district: sourceDistrict.name, name: sectorName, code });
        if (shouldApply) {
          const created = await client.territory.create({ data: { name: sectorName, code, type: 'SECTOR', parentId: districtId, isActive: true }, select: { id: true, name: true, type: true, parentId: true, code: true, isActive: true } });
          sectors.push(created);
        }
      }
    }
  }

  const officialDistrictNames = new Set(authority.districts.map((row) => normalizeAreaName(row.name)));
  const districtNameById = new Map(districts.map((row) => [row.id, row.name]));
  const officialPairKeys = new Set(authority.districts.flatMap((district) => district.sectors.map((sector) => `${normalizeAreaName(district.name)}\u0000${normalizeAreaName(sector)}`)));
  changes.keepUnlistedSectors = sectors.filter((sector) => {
    const districtName = districtNameById.get(sector.parentId);
    return officialDistrictNames.has(normalizeAreaName(districtName)) && !officialPairKeys.has(`${normalizeAreaName(districtName)}\u0000${normalizeAreaName(sector.name)}`);
  }).map((sector) => ({ district: districtNameById.get(sector.parentId), name: sector.name, code: sector.code }));

  const plannedCodes = [
    ...changes.createProvinces.map((row) => row.code),
    ...changes.createDistricts.map((row) => row.code),
    ...changes.createSectors.map((row) => row.code).filter(Boolean),
  ];
  if (new Set(plannedCodes).size !== plannedCodes.length) throw new Error('The territory plan contains duplicate generated codes.');
  if (plannedCodes.length) {
    const occupied = await client.territory.findMany({ where: { code: { in: plannedCodes } }, select: { code: true, name: true } });
    if (occupied.length) throw new Error(`Generated code ${occupied[0].code} already belongs to ${occupied[0].name}; no changes were made.`);
  }
  return changes;
}

async function main() {
  const run = async (client, applyChanges) => reconcile(client, applyChanges);
  const result = apply
    ? await prisma.$transaction((tx) => run(tx, true), { maxWait: 10000, timeout: 60000 })
    : await run(prisma, false);
  const summary = {
    mode: apply ? 'APPLY' : 'PREVIEW ONLY',
    workbookDistricts: authority.districtCount,
    workbookDistrictSectorPairs: authority.sectorPairCount,
    provincesToCreate: result.createProvinces.length,
    districtsToCreate: result.createDistricts.length,
    districtsToReactivate: result.activateDistricts.length,
    districtsToRelink: result.moveDistricts.length,
    sectorsToRenameOrReactivate: result.renameSectors.length,
    sectorsToCreate: result.createSectors.length,
    unlistedSectorsPreserved: result.keepUnlistedSectors.length,
    changes: result,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!apply) console.log('\nNo data was changed. Re-run with --apply only after reviewing this plan.');
}

main().catch((error) => {
  console.error(`Territory reconciliation stopped: ${error.message}`);
  process.exitCode = 1;
}).finally(async () => prisma.$disconnect());

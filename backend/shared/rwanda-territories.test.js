const test = require('node:test');
const assert = require('node:assert/strict');
const { authority, isOfficialDistrictSector, officialSectorsForDistrict, normalizeAreaName } = require('./rwanda-territories');

test('the territory authority has 30 districts and 416 distinct district-sector pairs', () => {
  const pairs = authority.districts.flatMap((district) => district.sectors.map((sector) => `${normalizeAreaName(district.name)}\u0000${normalizeAreaName(sector)}`));
  assert.equal(authority.districtCount, 30);
  assert.equal(authority.sectorPairCount, 416);
  assert.equal(new Set(pairs).size, 416);
});

test('repeated sector names remain scoped to their district', () => {
  assert.equal(isOfficialDistrictSector('BURERA', 'NEMBA'), true);
  assert.equal(isOfficialDistrictSector('GAKENKE', 'NEMBA'), true);
  assert.equal(isOfficialDistrictSector('BUGESERA', 'NEMBA'), false);
  assert.equal(officialSectorsForDistrict('BURERA').includes('NEMBA'), true);
});

test('normalization ignores case, accents, and punctuation without collapsing district identity', () => {
  assert.equal(isOfficialDistrictSector('Nyamagabe', 'Kibirizi'), false);
  assert.equal(isOfficialDistrictSector('Nyamagabe', 'Kibilizi'), true);
  assert.equal(isOfficialDistrictSector('Nyarugenge', 'Nyarugenge'), true);
  assert.notEqual(normalizeAreaName('Nemba'), normalizeAreaName('Nemba East'));
});

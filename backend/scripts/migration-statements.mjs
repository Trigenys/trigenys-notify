/** Legacy migrations contain plain statements; compound triggers must use an
 * explicit line-level breakpoint. Do not split a trigger on inner semicolons. */
export function migrationStatements(sql){
  const marker=/^-- statement-breakpoint\s*$/m;
  const compound=/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i;
  const strip=s=>s.replace(/^\s*--[^\n]*$/gm,'').trim();
  if(marker.test(sql))return sql.split(/^-- statement-breakpoint\s*$/gm).map(strip).filter(Boolean);
  const clean=strip(sql);
  if(compound.test(clean))throw Error('COMPOUND_MIGRATION_REQUIRES_BREAKPOINTS');
  return clean.split(';').map(s=>s.trim()).filter(Boolean);
}

fx_version 'cerulean'
game 'gta5'

name 'fivem-rp-inventory'
description 'Server-authoritative inventory: slots, weight, stacks, trunks, stashes and drops'
version '0.1.0'

-- Built by `npm run build`: esbuild bundles each side, Vite builds the NUI into web/dist.
server_script 'dist/server.js'
client_script 'dist/client.js'

ui_page 'web/dist/index.html'
files {
  'web/dist/index.html',
  'web/dist/**/*',
}

-- The database layer every FiveM framework uses; queries are parameterised through it.
dependency 'oxmysql'

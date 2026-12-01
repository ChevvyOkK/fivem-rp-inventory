-- A shop written in Lua on top of fivem-rp-inventory and fivem-rp-economy.
fx_version 'cerulean'
game 'gta5'
lua54 'yes'

server_script 'server.lua'
client_script 'client.lua'

dependencies {
  'fivem-rp-inventory',
  'fivem-rp-economy',
}

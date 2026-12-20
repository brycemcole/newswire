require_relative 'asc'

# Automatic signing on a fresh runner mints a development certificate whose private key dies with the
# runner. Revoke those so the team never hits Apple's certificate limit; personal certificates are left alone.

certs = api(:get, '/v1/certificates?filter[certificateType]=DEVELOPMENT,IOS_DEVELOPMENT&limit=200')['data']
stale = certs.select { |c| "#{c.dig('attributes', 'name')} #{c.dig('attributes', 'displayName')}".include?('Created via API') }
stale.each do |cert|
  api(:delete, "/v1/certificates/#{cert['id']}")
  puts "Revoked #{cert.dig('attributes', 'displayName') || cert['id']} (expires #{cert.dig('attributes', 'expirationDate')})"
end
puts "#{stale.size} CI development certificate(s) revoked, #{certs.size - stale.size} kept"

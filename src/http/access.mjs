import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

export function networkAccess(lanIp, loopback) {
  const interfaces = Object.values(networkInterfaces()).flat();
  const ipv4 = interfaces.filter(entry => entry.family === 'IPv4' && !entry.internal && entry.cidr);
  let lan;
  if (!lanIp) {
    lan = ipv4.find(
      entry => entry.mac !== '00:00:00:00:00:00' && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(entry.address),
    );
  } else if (lanIp !== 'off') {
    lan = ipv4.find(entry => entry.address === lanIp);
    if (!lan) throw new Error('TVBOX_LAN_IP 必须是本机网卡的 IPv4 地址。');
  }
  const subnet = new BlockList();
  if (lan) subnet.addSubnet(lan.address, Number(lan.cidr.split('/')[1]));

  return {
    lanIp: lan?.address,
    listenHost: lan ? '0.0.0.0' : loopback,
    origin(req, port) {
      const { localAddress, remoteAddress } = req.socket;
      const host = req.headers.host;
      const origin = `http://${host}`;
      if (localAddress === loopback && remoteAddress === loopback) {
        if (host !== `${loopback}:${port}` && host !== `localhost:${port}`) return;
      } else {
        if (
          !lan ||
          localAddress !== lan.address ||
          host !== `${lan.address}:${port}` ||
          !isIPv4(remoteAddress) ||
          !subnet.check(remoteAddress)
        )
          return;
      }
      if (
        (req.headers.origin && req.headers.origin !== origin) ||
        ['same-site', 'cross-site'].includes(req.headers['sec-fetch-site'])
      )
        return;
      if (
        req.method === 'POST' &&
        req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json'
      )
        return;
      return origin;
    },
  };
}

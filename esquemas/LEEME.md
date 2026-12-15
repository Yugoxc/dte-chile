# Esquemas XML oficiales del SII

> **Fuente y derechos.** Los XSD de esta carpeta **los publica el SII** en su sitio de factura electrónica
> (página de formatos XML: https://www.sii.cl/servicios_online/3532-formato_xml-3811.html). Se incluyen aquí solo
> para **validar** los documentos antes de firmarlos y enviarlos. Los derechos sobre ellos son del SII; este
> proyecto no los creó ni los respalda. Si el SII publica una versión nueva, la fuente de verdad es su sitio.

Copias de los XSD del SII, sin modificar salvo una excepción indicada más abajo (versión «Fecha Actualización 06/02/2026» en `DTE_v10.xsd`),
descargadas el 2026-12-06 de:

- https://www.sii.cl/factura_electronica/factura_mercado/schema_dte.zip
  (página de origen: https://www.sii.cl/servicios_online/3532-formato_xml-3811.html)

Archivos: `DTE_v10.xsd`, `EnvioDTE_v10.xsd`, `SiiTypes_v10.xsd`, `xmldsignature_v10.xsd`.

Intercambio entre contribuyentes (recepción, etapas 2–3), descargados el 2026-12-06 de la misma página de origen:

- https://www.sii.cl/factura_electronica/factura_mercado/schema_ic.zip → `RespuestaEnvioDTE_v10.xsd`
  (respuesta de intercambio: recepción de envío, resultado de la revisión comercial y envío de recibos).
- https://www.sii.cl/factura_electronica/factura_mercado/schema19983.zip (Ley 19.983) → `EnvioRecibos_v10.xsd`
  y `Recibos_v10.xsd` (recibo de mercaderías o servicios prestados).

De esos dos zips solo se copian esos tres archivos: sus `SiiTypes_v10.xsd` y `xmldsignature_v10.xsd`
(2006 el primero) son versiones viejas de los que ya están, y los tres XSD nuevos compilan y validan
con los vigentes de `schema_dte.zip`.

Libros de compra y venta (IECV, certificación), descargados el 2026-12-06 de la misma página de origen:

- https://www.sii.cl/factura_electronica/factura_mercado/schema_iecv.zip → `LibroCV_v10.xsd`, `LceCoCertif_v10.xsd`,
  `LceCal_v10.xsd` y `LceSiiTypes_v10.xsd` (LibroCV importa LceCoCertif, que incluye a los otros dos). El `xmldsignature_v10.xsd`
  del zip es idéntico byte a byte al que ya estaba. `LibroCV_v10.xsd`, `LceCoCertif_v10.xsd` y `LceCal_v10.xsd` están sin modificar.
- **Única modificación**: `LceSiiTypes_v10.xsd`, tipo `MontoType`, `maxInclusive` de `999999999999999999999999999999.9999`
  (34 dígitos) a `99999999999999.9999`. libxml2 (2.9.x, el de `xmllint` en el contenedor) no compila un decimal tan largo y sin
  este cambio el libro no se puede validar. Solo afecta a los tipos de `LceCal`/`LceCoCertif` (libros contables electrónicos),
  que el libro de compra y venta no emite. Original: sha256 `fcccac6db4de9a74e157316d46abfa3f529086f55d45e68a9974204a25d98ca2`.
  Si el SII publica una versión nueva, volver a aplicar el mismo cambio.

Se usan en `src/sii/validar-xsd.ts` con `xmllint --noout --schema`. Si el SII publica una
versión nueva, reemplazar los archivos y volver a correr las pruebas (`tests/sii/dte.test.ts`, `tests/sii/esquemas-intercambio.test.ts`).

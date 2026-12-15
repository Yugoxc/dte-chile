# Política de seguridad

## Cómo reportar una vulnerabilidad

Usa un **GitHub Security Advisory privado** de este repositorio: en la pestaña **Security**, botón **Report a vulnerability**.

**No abras un issue público ni un pull request** para describir una vulnerabilidad: dejaría el problema a la vista de todos antes de que exista un arreglo.

Incluye, en lo posible:

- qué parte del código o qué ruta afecta,
- cómo reproducirlo, con datos **ficticios**,
- qué impacto tiene (por ejemplo: filtra una llave, permite emitir sin permiso, permite saltarse la autenticación),
- una propuesta de arreglo, si la tienes.

### Qué NO adjuntar

**Nunca** adjuntes ni pegues, ni en el reporte ni en una captura:

- certificados digitales (`.pfx`, `.p12`) ni sus claves,
- archivos CAF ni sus llaves privadas,
- XML o PDF de documentos reales, ni datos de contribuyentes reales,
- tokens, claves de API, secretos de cliente ni cadenas de conexión.

Si para reproducir el problema necesitas esos datos, descríbelos y usa valores falsos. Si por error filtraste algún secreto real, avísalo en el reporte para que quien lo administre pueda revocarlo.

## Qué esperar

Es un proyecto mantenido con recursos limitados. Se intentará acusar recibo y evaluar el reporte lo antes posible, pero no hay un plazo garantizado. Cuando haya un arreglo, se coordinará la divulgación contigo.

## Versiones con soporte

Solo la rama principal (`main`). No hay versiones antiguas con soporte.

## Fuera de alcance

- Fallas del SII, de Microsoft o del proveedor de almacenamiento: repórtalas a quien corresponda.
- Un despliegue mal configurado (puertos expuestos, secretos en un repositorio propio, buzón sin acotar). Las buenas prácticas están en [docs/seguridad.md](docs/seguridad.md).
